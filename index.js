/**
 * Host half of `dsh-task-hub` — 任务中枢.
 *
 * Wires five pieces onto one context and nothing else:
 *   store      任务数据（本地或 NAS 上的 tasks.json，原子写 + 每日快照）
 *   api        /api/local/task-hub/*（面板读取与操作）
 *   tools      task_add / task_update / task_list / task_done / task_projects
 *   commands   /t /done /due（本地读写，零 token）
 *   patrol     ctx.timer.interval 巡检：提醒、逾期升级、周期补生、每日快照
 *
 * `apply` stays synchronous so the row never depends on disk latency to
 * activate; the store initializes in a promise every consumer awaits, and a
 * failed initialization surfaces on the first tool call and in the log instead
 * of being swallowed.
 */

import { DEFAULT_DATA_DIR, PRIORITIES, PROJECT_KINDS, TASK_STATUSES, TaskStore, resolveAddStatus } from './lib/store.js'
import { fileURLToPath } from 'node:url'
import { registerApi } from './lib/api.js'
import { createPatrol } from './lib/patrol.js'
import { writeBackTask } from './lib/writeback.js'
import { TemplateStore, buildSuggestions } from './lib/projects.js'
import { resolveHelperExe, shouldStartHelper, startHelper } from './lib/hotkey.js'

/** Loader entry name. */
export const name = 'dsh-task-hub'

/** Host services this plugin cannot work without. */
export const inject = ['webServer', 'tools', 'commands', 'timer']

/** `DSH_HOME` as exported by the harness (empty when not provided). */
const DSH_HOME = process.env.DSH_HOME ?? ''

/** Skills root scanned for METHODOLOGY steps (read-only). */
export const DEFAULT_SKILLS_DIR = DSH_HOME === '' ? '' : `${DSH_HOME}\\skills`

/** Methodology note roots scanned for step lists (read-only). */
export const DEFAULT_METHODOLOGY_DIRS = Object.freeze([])

/**
 * Skills whose METHODOLOGY steps become template candidates.
 * Empty array = scan every skill directory.
 */
export const DEFAULT_SKILLS_WHITELIST = Object.freeze([])

/**
 * Methodology directories (by basename) whose notes are scanned.
 * Empty array = scan every configured directory.
 */
export const DEFAULT_METHODOLOGY_WHITELIST = Object.freeze([])

/**
 * Row configuration defaults (`cordis.patch.yml` may override every field).
 *
 * Deliberately NOT a schemastery `Config`: external plugins installed with
 * `file:` cannot resolve `@deepseek-ai/schemastery` (it only lives inside the
 * app.asar), and importing it aborts activation with ERR_MODULE_NOT_FOUND.
 * `apply` validates/coerces each value itself and falls back to these defaults,
 * so a bad config degrades to defaults instead of failing the whole row.
 */
export const CONFIG_DEFAULTS = Object.freeze({
	dataDir: DEFAULT_DATA_DIR,
	remindLeadMin: 60,
	backupKeepDays: 30,
	patrolIntervalSec: 60,
	// Neutral self marker: a task whose assignee contains it is "mine"
	// (`watch` is derived from it for other assignees).
	me: 'me',
	// Weekly report: how many natural weeks (Monday-based) to look back.
	reportWeeks: 4,
	// Suspected duplicates: max reported pairs. Duplicates are only looked for
	// ACROSS different source documents (two rows of one workbook, two lines of
	// one daily note, two items of one list are different tasks by definition).
	duplicateLimit: 50,
	// Experience-template scan: skills root and methodology note roots (read-only).
	skillsDir: DEFAULT_SKILLS_DIR,
	// Only these skills are scanned (case-insensitive); `[]` scans every skill.
	skillsWhitelist: [...DEFAULT_SKILLS_WHITELIST],
	methodologyDirs: [...DEFAULT_METHODOLOGY_DIRS],
	// Only methodology dirs with these basenames are scanned; `[]` scans all.
	methodologyWhitelist: [...DEFAULT_METHODOLOGY_WHITELIST],
	// Markdown intake sources (must be configured to be scanned).
	taskNotesDir: '',
	dailyFile: '',
	// Windows quick-add hotkey helper: `false` (default) never launches the
	// compiled sidecar; set `true` only after building helper/QuickAddHotkey.exe.
	quickAddHelper: false,
})

/**
 * Merge defined row config values over the defaults (an explicit `undefined`
 * never erases a default; an explicit `''` is kept so it can mean "unset").
 * @param {object} [config] - raw row config.
 * @returns {object} the effective config.
 */
function withDefaults(config) {
	const effective = { ...CONFIG_DEFAULTS }
	for (const [key, value] of Object.entries(config ?? {})) {
		if (value !== undefined) effective[key] = value
	}
	return effective
}

/** Projected task fields returned by the tools and the REST API. */
function brief(task) {
	return {
		id: task.id,
		title: task.title,
		status: task.status,
		projects: [...task.projects],
		due: task.due ?? null,
		priority: task.priority,
		every: task.every ?? null,
		assignee: task.assignee ?? null,
		watch: task.watch === true,
	}
}

/** JSON schema of {@link brief}. */
const TASK_BRIEF_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['id', 'title', 'status', 'projects', 'due', 'priority', 'every', 'assignee', 'watch'],
	properties: {
		id: { type: 'string' },
		title: { type: 'string' },
		status: { type: 'string' },
		projects: { type: 'array', items: { type: 'string' } },
		due: { oneOf: [{ type: 'string' }, { type: 'null' }] },
		priority: { type: 'string' },
		every: { oneOf: [{ type: 'string' }, { type: 'null' }] },
		assignee: { oneOf: [{ type: 'string' }, { type: 'null' }] },
		watch: { type: 'boolean' },
	},
}

/** JSON schema of one project row. */
const PROJECT_BRIEF_SCHEMA = {
	type: 'object',
	additionalProperties: false,
	required: ['id', 'name', 'kind', 'status', 'deadline', 'open', 'total'],
	properties: {
		id: { type: 'string' },
		name: { type: 'string' },
		kind: { type: 'string' },
		status: { type: 'string' },
		deadline: { oneOf: [{ type: 'string' }, { type: 'null' }] },
		open: { type: 'integer' },
		total: { type: 'integer' },
	},
}

function line(task) {
	const due = task.due === null || task.due === undefined ? '无截止' : task.due.slice(5, 16).replace('T', ' ')
	return `${task.priority} ${task.id} [${task.status}] ${task.title}（${due}）`
}

/**
 * Register the plugin on the Host context.
 * @param {object} ctx - cordis context.
 * @param {object} config - validated row config.
 * @returns {() => void} disposer removing every registration.
 */
export function apply(ctx, config) {
	const logger = ctx.logger ?? console
	const rowConfig = withDefaults(config)
	const store = new TaskStore({
		dataDir: rowConfig.dataDir,
		remindLeadMin: rowConfig.remindLeadMin,
		backupKeepDays: rowConfig.backupKeepDays,
		logger,
		// Phase 3: mirror a `done` task back into its markdown source. The hook
		// never throws (writeBackTask catches), and the store swallows its failure
		// anyway — an unavailable source dir must not fail `task_done`.
		onCompleted: (task) => writeBackTask(task, { logger }),
	})
	const templates = new TemplateStore({ dataDir: rowConfig.dataDir, logger })
	const patrol = createPatrol({ store, config: rowConfig, logger })

	let initFailure = null
	const started = store.init().then(
		() => store,
		(error) => {
			initFailure = error
			logger?.error?.(`task-hub: 数据目录初始化失败（${store.dataDir}）：${error.message}`)
			throw error
		},
	)
	// Keep an early rejection from becoming an unhandled rejection before the
	// first consumer awaits `ready()`.
	started.catch(() => {})
	const ready = () => started

	const disposers = []
	// Shared quick-add intent: the hotkey helper stamps helper/.quickadd-intent
	// (its token cannot write outside the workspace), the /quickadd route reads it,
	// and the panel polls that route. Lives here so both halves share one path.
	const quickAddIntentPath = fileURLToPath(new URL('./helper/.quickadd-intent', import.meta.url))
	const quickAdd = { at: 0 }

	disposers.push(registerApi(ctx, { store, patrol, templates, config: rowConfig, logger, quickAdd, quickAddIntentPath }))

	// --- Windows quick-add hotkey helper --------------------------------------
	// Resident sidecar (helper/QuickAddHotkey.exe): system-wide Ctrl+Alt+N → focus
	// the DSH window → F13 → new-task drawer. Spawn = CreateProcess (no SmartScreen);
	// the exe self-deduplicates via its single-instance mutex and deliberately
	// survives this plugin row so the hotkey stays armed even after DSH exits.
	// `quickAddHelper: false` in the plugin config opts out; missing exe = skip.
	{
		const helperExe = resolveHelperExe()
		if (shouldStartHelper(rowConfig, helperExe)) {
			startHelper({ exePath: helperExe, logger })
		}
	}

	// --- agent tools ---------------------------------------------------------
	disposers.push(ctx.tools.register({
		name: 'task_add',
		description: '在任务中枢新建一条任务（写入 NAS 上的 tasks.json）。用户说「记一下/加个任务/提醒我…」时用；due 直接传中文原文（周五18点、明天、30分钟后、下周二前），周期传 every（每天、工作日18点、每周一三五）。返回 {id,title,status,projects,due,priority,every}。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			required: ['title'],
			properties: {
				title: { type: 'string', description: '任务标题（中文即可）。未指定 projects 时按标题推断归属（标题含项目名尾段时归到对应项目；含「跨项目/所有项目」等字样时归杂项项目）。' },
				due: { type: 'string', description: '截止时间原文：2026-12-01、明天、周五18点、30分钟后、下周二前、工作日18点；省略表示无截止。' },
				priority: { type: 'string', enum: [...PRIORITIES], description: '优先级，默认 P1。' },
				projects: { type: 'array', items: { type: 'string' }, description: '项目名或 id，如 ["工作/alpha"]、["alpha"]，可多个；省略则按标题推断。' },
				waiting_on: { type: 'string', description: 'waiting 状态必填：等谁、等什么。' },
				every: { type: 'string', description: '周期原文：每天、工作日18点、每周一三五、每月5号。设了周期，完成时会自动生成下一实例。' },
				acceptance: { type: 'string', description: '验收判据；没有证据时任务只能到 unverified。' },
				depends: { type: 'array', items: { type: 'string' }, description: '依赖的任务 id；未全部 done 时自动进入 blocked。' },
				parent: { type: 'string', description: '父任务 id（子任务）。' },
				assignee: { type: 'string', description: '负责人（团队关注）：填人名如「李四」；省略/null 表示我自己。' },
				watch: { type: 'boolean', description: 'true = 我关注但不是我干（负责人不是我时置 true）。' },
			},
		},
		output: {
			schema: TASK_BRIEF_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: `已新建 ${value.id}「${value.title}」→ ${value.status}，截止 ${value.due ?? '无'}，项目 ${value.projects.join('/')}` }],
		},
		async execute(args, exec) {
			await ready()
			// `waiting_on` implies a waiting card (the tool has no status input).
			const resolved = resolveAddStatus(undefined, args.waiting_on)
			const { task } = await store.addTask({
				title: args.title,
				due: args.due,
				priority: args.priority,
				projects: args.projects,
				status: resolved.status,
				waiting_on: resolved.waiting_on ?? undefined,
				every: args.every,
				acceptance: args.acceptance,
				depends: args.depends,
				parent: args.parent,
				assignee: args.assignee,
				watch: args.watch,
				source: { type: 'chat', ref: exec.agent === undefined ? '' : String(exec.agent.id) },
			})
			return brief(task)
		},
		presentCall: (args) => ({ card: 'generic', title: `新建任务：${args.title}`, kind: 'other' }),
	}))

	disposers.push(ctx.tools.register({
		name: 'task_update',
		description: '修改任务中枢的一条任务。改状态（todo/doing/waiting/blocked/unverified/done）、优先级、截止（中文原文）、项目、依赖、周期或验收判据时用。状态 done 必须有 acceptance.evidence，否则落 unverified；status=waiting 必须给 waiting_on。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			required: ['id', 'patch'],
			properties: {
				id: { type: 'string', description: '任务 id，如 t12。' },
				patch: {
					type: 'object',
					additionalProperties: false,
					properties: {
						title: { type: 'string' },
						detail: { type: 'string' },
						status: { type: 'string', enum: [...TASK_STATUSES] },
						priority: { type: 'string', enum: [...PRIORITIES] },
						due: { type: 'string', description: '截止时间原文或 ISO 时间戳。' },
						every: { type: 'string', description: '周期原文；空字符串表示取消周期。' },
						projects: { type: 'array', items: { type: 'string' } },
						waiting_on: { type: 'string' },
						depends: { type: 'array', items: { type: 'string' } },
						acceptance: { type: 'string', description: '验收判据文本。' },
						tags: { type: 'array', items: { type: 'string' } },
						notes: { type: 'array', items: { type: 'string' } },
						lesson: { type: 'string' },
						parent: { type: 'string' },
						assignee: { type: 'string', description: '负责人；null 或空字符串表示我自己。' },
						watch: { type: 'boolean', description: 'true = 我关注但不是我干。' },
					},
				},
			},
		},
		output: {
			schema: TASK_BRIEF_SCHEMA,
			render: (_args, value) => [{ type: 'text', text: `已更新 ${value.id}「${value.title}」→ ${value.status}，截止 ${value.due ?? '无'}` }],
		},
		async execute(args) {
			await ready()
			const { task } = await store.updateTask(args.id, args.patch ?? {})
			return brief(task)
		},
	}))

	disposers.push(ctx.tools.register({
		name: 'task_list',
		description: '查询任务中枢。可按状态、项目、截止桶（today/overdue/week/nodue）过滤，按优先级 + 截止排序。用户问「今天要做什么/哪些逾期/某项目还有哪些任务」时用。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			properties: {
				status: { type: 'string', enum: [...TASK_STATUSES], description: '只看某一状态。' },
				project: { type: 'string', description: '项目名或 id，如 "alpha" 或 "工作/alpha"。' },
				due: { type: 'string', enum: ['today', 'overdue', 'week', 'nodue'], description: '截止时间桶。' },
				limit: { type: 'integer', description: '最多返回多少条，默认 20。' },
			},
		},
		output: {
			schema: {
				type: 'object',
				additionalProperties: false,
				required: ['tasks', 'total'],
				properties: {
					tasks: { type: 'array', items: TASK_BRIEF_SCHEMA },
					total: { type: 'integer' },
				},
			},
			render: (_args, value) => [{
				type: 'text',
				text: value.total === 0
					? '没有符合条件的任务。'
					: `共 ${value.total} 条：\n${value.tasks.map((task) => line(task)).join('\n')}`,
			}],
		},
		async execute(args) {
			await ready()
			const filter = {
				status: args.status,
				project: args.project,
				due: args.due,
				limit: args.limit ?? 20,
			}
			const tasks = store.list(filter).map(brief)
			return { tasks, total: tasks.length }
		},
	}))

	disposers.push(ctx.tools.register({
		name: 'task_done',
		description: '把任务标记完成。给了 evidence（文件+行号、命令+输出等证据）落 done；没给证据落 unverified（面板显示「未验收」）。周期任务会自动生成下一实例；被阻塞的任务会自动解锁。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			required: ['id'],
			properties: {
				id: { type: 'string', description: '任务 id。' },
				evidence: { type: 'string', description: '验收证据；省略 = 未验收。' },
			},
		},
		output: {
			schema: {
				type: 'object',
				additionalProperties: false,
				required: ['id', 'title', 'status', 'spawned', 'unlocked'],
				properties: {
					id: { type: 'string' },
					title: { type: 'string' },
					status: { type: 'string' },
					spawned: {
						oneOf: [
							{
								type: 'object',
								additionalProperties: false,
								required: ['id', 'title', 'due'],
								properties: {
									id: { type: 'string' },
									title: { type: 'string' },
									due: { oneOf: [{ type: 'string' }, { type: 'null' }] },
								},
							},
							{ type: 'null' },
						],
					},
					unlocked: { type: 'array', items: { type: 'string' } },
				},
			},
			render: (_args, value) => [{
				type: 'text',
				text: `${value.id}「${value.title}」→ ${value.status}`
					+ (value.spawned === null ? '' : `；下一实例 ${value.spawned.id}（${value.spawned.due ?? '无截止'}）`)
					+ (value.unlocked.length === 0 ? '' : `；解锁 ${value.unlocked.join('、')}`),
			}],
		},
		async execute(args) {
			await ready()
			const { task, spawned, unlocked } = await store.completeTask(args.id, args.evidence)
			return {
				id: task.id,
				title: task.title,
				status: task.status,
				spawned: spawned === null ? null : { id: spawned.id, title: spawned.title, due: spawned.due ?? null },
				unlocked,
			}
		},
	}))

	disposers.push(ctx.tools.register({
		name: 'task_projects',
		description: '管理任务中枢的项目空间：list 列出所有项目（含未完成数）、add 新建、update 改名/改分类/设截止、archive 归档。',
		parameters: {
			type: 'object',
			additionalProperties: false,
			required: ['action'],
			properties: {
				action: { type: 'string', enum: ['list', 'add', 'update', 'archive'], description: '操作类型。' },
				id: { type: 'string', description: '项目 id（update/archive 必填）。' },
				name: { type: 'string', description: '项目名；分级用斜杠，如 工作/alpha。' },
				kind: { type: 'string', enum: [...PROJECT_KINDS], description: '项目分类。' },
				deadline: { type: 'string', description: '项目结束点（ISO 时间戳或中文原文）。' },
				notes: { type: 'string', description: '备注。' },
			},
		},
		output: {
			schema: {
				type: 'object',
				additionalProperties: false,
				required: ['projects'],
				properties: { projects: { type: 'array', items: PROJECT_BRIEF_SCHEMA } },
			},
			render: (_args, value) => [{
				type: 'text',
				text: value.projects.map((project) => `${project.id} ${project.name}（${project.kind}，未完成 ${project.open}/${project.total}${project.deadline === null ? '' : `，截止 ${project.deadline}`}）`).join('\n'),
			}],
		},
		async execute(args) {
			await ready()
			const payload = { id: args.id, name: args.name, kind: args.kind, deadline: args.deadline, notes: args.notes }
			const { projects } = await store.projects(args.action, payload)
			return {
				projects: projects.map((project) => ({
					id: project.id,
					name: project.name,
					kind: project.kind,
					status: project.status,
					deadline: project.deadline ?? null,
					open: project.open,
					total: project.total,
				})),
			}
		},
	}))

	// --- local slash commands (zero token) -----------------------------------
	disposers.push(ctx.commands.register({
		name: 't',
		description: '任务中枢：/t 今天 · /t overdue 逾期 · /t <项目> 某项目 · /t all 全部未完成',
		input: { hint: '[today|overdue|all|<项目>]' },
		async handler(invocation) {
			try {
				await ready()
				const argument = invocation.rawInput.trim()
				const scope = argument.length === 0 ? 'today' : argument
				let tasks
				if (scope === 'today') tasks = store.list({ due: 'today', includeDone: false })
				else if (scope === 'overdue') tasks = store.list({ due: 'overdue', includeDone: false })
				else if (scope === 'all') tasks = store.list({ includeDone: false })
				else tasks = store.list({ project: scope, includeDone: false })
				const open = tasks.filter((task) => task.status !== 'done')
				const shown = open.slice(0, 20).map(line)
				const more = open.length > shown.length ? `\n…还有 ${open.length - shown.length} 条` : ''
				return {
					kind: 'success',
					text: open.length === 0
						? `任务中枢：${scope} 没有未完成任务。`
						: `任务中枢 ${scope}（${open.length} 条）：\n${shown.join('\n')}${more}`,
				}
			} catch (error) {
				return { kind: 'error', text: `任务中枢：${error instanceof Error ? error.message : String(error)}` }
			}
		},
	}))

	disposers.push(ctx.commands.register({
		name: 'done',
		description: '任务中枢：/done <任务id> [验收证据]',
		input: { hint: '<id> [evidence]' },
		async handler(invocation) {
			try {
				await ready()
				const [id, ...rest] = invocation.rawInput.trim().split(/\s+/)
				if (id === undefined || id.length === 0) return { kind: 'error', text: '用法：/done <任务id> [验收证据]' }
				const evidence = rest.join(' ').trim()
				const { task, spawned, unlocked } = await store.completeTask(id, evidence)
				const parts = [`${task.id}「${task.title}」→ ${task.status}`]
				if (spawned !== null) parts.push(`下一实例 ${spawned.id}（${spawned.due ?? '无截止'}）`)
				if (unlocked.length > 0) parts.push(`解锁 ${unlocked.join('、')}`)
				return { kind: 'success', text: `任务中枢：${parts.join('；')}` }
			} catch (error) {
				return { kind: 'error', text: `任务中枢：${error instanceof Error ? error.message : String(error)}` }
			}
		},
	}))

	disposers.push(ctx.commands.register({
		name: 'due',
		description: '任务中枢：/due <任务id> <时间原文>（如 周五18点、明天、2026-12-01）',
		input: { hint: '<id> <time text>' },
		async handler(invocation) {
			try {
				await ready()
				const text = invocation.rawInput.trim()
				const space = text.indexOf(' ')
				if (space <= 0) return { kind: 'error', text: '用法：/due <任务id> <时间原文>' }
				const id = text.slice(0, space).trim()
				const due = text.slice(space + 1).trim()
				const { task } = await store.updateTask(id, { due })
				return { kind: 'success', text: `任务中枢：${task.id}「${task.title}」截止 → ${task.due ?? '无'}` }
			} catch (error) {
				return { kind: 'error', text: `任务中枢：${error instanceof Error ? error.message : String(error)}` }
			}
		},
	}))

	// --- project creation / suggestions (local, zero token) -----------------
	disposers.push(ctx.commands.register({
		name: 'proj',
		description: '任务中枢项目：/proj add <名称> [kind] [deadline] · /proj suggest <kind> 看建议任务清单',
		input: { hint: 'add <name> [kind] [deadline] | suggest <kind>' },
		async handler(invocation) {
			try {
				await ready()
				const parts = invocation.rawInput.trim().split(/\s+/).filter((part) => part.length > 0)
				const action = (parts[0] ?? '').toLowerCase()
				if (action === 'add') {
					const name = parts[1]
					if (name === undefined) return { kind: 'error', text: '用法：/proj add <名称> [company-project|company-misc|personal] [deadline]' }
					const kind = parts[2] ?? 'personal'
					if (!PROJECT_KINDS.includes(kind)) {
						return { kind: 'error', text: `任务中枢：未知项目分类「${kind}」（${PROJECT_KINDS.join(' / ')}）` }
					}
					const deadline = parts.length > 3 ? parts.slice(3).join(' ') : null
					const { created } = await store.projects('add', { name, kind, deadline })
					return { kind: 'success', text: `任务中枢：已建项目 ${created?.id ?? ''}「${name}」（${kind}${deadline === null ? '' : `，截止 ${deadline}`}）` }
				}
				if (action === 'suggest') {
					const kind = parts[1] ?? 'personal'
					// Optional second argument: a deadline that scales the durations.
					const deadline = parts.length > 2 ? parts.slice(2).join(' ') : undefined
					const list = await templates.list()
					const state = store.read()
					const scaled = buildSuggestions({ templates: list, tasks: state.tasks, projects: state.projects, kind, limit: 8, deadline })
					const items = scaled.items
					if (items.length === 0) return { kind: 'success', text: `任务中枢：${kind} 暂无建议（模板与历史里都没有匹配项）` }
					const window = scaled.windowDays === null ? '' : `（按 ${scaled.windowDays} 天窗口缩放，k=${Number(scaled.scale).toFixed(2)}）\n`
					const lines = items.slice(0, 15).map((item) => {
						const days = item.scaledDays ?? item.typicalDays
						return `${item.priority} ${item.title}${days === null || days === undefined ? '' : `（约 ${days} 天）`} · ${item.sourceRef}`
					})
					return { kind: 'success', text: `任务中枢：${kind} 建议 ${items.length} 条\n${window}${lines.join('\n')}` }
				}
				return { kind: 'error', text: '用法：/proj add <名称> [kind] [deadline] · /proj suggest <kind> [deadline]' }
			} catch (error) {
				return { kind: 'error', text: `任务中枢：${error instanceof Error ? error.message : String(error)}` }
			}
		},
	}))

	// --- patrol timer (local only, never calls a model) ----------------------
	const intervalMs = Math.max(10, rowConfig.patrolIntervalSec ?? 60) * 1000
	const stopTimer = ctx.timer.interval(() => {
		ready()
			.then(() => patrol.run())
			.catch((error) => {
				if (initFailure === error) return
				logger?.error?.(`task-hub: 巡检跳过：${error instanceof Error ? error.message : String(error)}`)
			})
	}, intervalMs)

	logger?.info?.(`task-hub: 已就绪（${store.dataDir}，巡检 ${intervalMs / 1000}s）`)

	return () => {
		stopTimer()
		for (const dispose of disposers.reverse()) {
			try {
				dispose()
			} catch (error) {
				logger?.warn?.(`task-hub: 卸载失败：${error instanceof Error ? error.message : String(error)}`)
			}
		}
	}
}
