/**
 * Project creation + the experience-template library.
 *
 * `templates.json` lives next to `tasks.json` (DESIGN §3.6) and is seeded once
 * with three starter templates; after that it is user data and never rewritten
 * by the plugin. Suggestions are computed locally — no model call — from:
 *   ① template items matching the project kind,
 *   ② historical task titles of projects with the same kind (deduped by title,
 *      ordered by how often they were created),
 *   ③ nothing else (LLM-based experience mining is explicitly out of scope).
 */

import { copyFile, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { titleKey } from './collect.js'
import { toLocalIso } from './timeparse.js'

/** Starter templates written on first use. */
export const TEMPLATE_SEEDS = Object.freeze([
	{
		id: 'tpl1',
		name: '软件项目版本流',
		kind: 'company-project',
		source: 'plugin',
		source_ref: 'DESIGN §3.6 种子',
		items: [
			{ title: '开题：环境搭建 + 基线确认', default_priority: 'P0', typical_days: 3 },
			{ title: '编码前检查（lint / 依赖 / 接口约定）', default_priority: 'P0', typical_days: 2 },
			{ title: '开发 + 回归测试 signoff', default_priority: 'P1', typical_days: 5 },
			{ title: '发布交接文档 + 版本冻结', default_priority: 'P1', typical_days: 2 },
			{ title: '版本收尾报告', default_priority: 'P2', typical_days: 2 },
		],
		usage_count: 0,
		last_used_at: null,
	},
	{
		id: 'tpl2',
		name: '报销杂事',
		kind: 'company-misc',
		source: 'plugin',
		source_ref: 'DESIGN §3.6 种子',
		items: [
			{ title: '收集并核对发票', default_priority: 'P1', typical_days: 2 },
			{ title: '填报销单', default_priority: 'P1', typical_days: 1 },
			{ title: '提交并跟进审批', default_priority: 'P2', typical_days: 3 },
		],
		usage_count: 0,
		last_used_at: null,
	},
	{
		id: 'tpl3',
		name: '个人小工具',
		kind: 'personal',
		source: 'plugin',
		source_ref: 'DESIGN §3.6 种子',
		items: [
			{ title: '明确需求与验收标准', default_priority: 'P1', typical_days: 1 },
			{ title: '最小可用版本', default_priority: 'P1', typical_days: 3 },
			{ title: '使用说明 + 交付', default_priority: 'P2', typical_days: 1 },
		],
		usage_count: 0,
		last_used_at: null,
	},
])

/** Schema version of `templates.json`. */
export const TEMPLATES_SCHEMA = 1

/**
 * Absolute path of the template library.
 * @param {string} dataDir - the data directory.
 * @returns {string} the file path.
 */
export function templatesPath(dataDir) {
	return path.join(dataDir, 'templates.json')
}

/**
 * Local date `days` from now at 18:00, as a `tasks.json` timestamp.
 * @param {unknown} days - whole days.
 * @param {() => Date} [now] - clock.
 * @returns {string|null} the due timestamp, or null when `days` is not a number.
 */
export function dueAfterDays(days, now = () => new Date()) {
	const amount = typeof days === 'number' ? days : Number(days)
	if (!Number.isFinite(amount)) return null
	const base = now()
	return toLocalIso(new Date(base.getFullYear(), base.getMonth(), base.getDate() + Math.round(amount), 18, 0, 0, 0))
}

/**
 * Clean one template record read from disk.
 * @param {object} raw - stored template.
 * @param {number} index - position, for the fallback id.
 * @returns {object} the normalized template.
 */
function normalizeTemplate(raw, index) {
	const items = Array.isArray(raw?.items) ? raw.items : []
	return {
		id: typeof raw?.id === 'string' && raw.id.length > 0 ? raw.id : `tpl${index + 1}`,
		name: typeof raw?.name === 'string' ? raw.name : `模板${index + 1}`,
		kind: typeof raw?.kind === 'string' ? raw.kind : 'company-misc',
		source: typeof raw?.source === 'string' ? raw.source : 'plugin',
		source_ref: typeof raw?.source_ref === 'string' ? raw.source_ref : null,
		items: items
			.filter((item) => item !== null && typeof item === 'object' && typeof item.title === 'string' && item.title.trim().length > 0)
			.map((item) => ({
				title: String(item.title).trim(),
				default_priority: ['P0', 'P1', 'P2'].includes(item.default_priority) ? item.default_priority : 'P1',
				typical_days: typeof item.typical_days === 'number' && Number.isFinite(item.typical_days) ? item.typical_days : null,
			})),
		usage_count: typeof raw?.usage_count === 'number' && Number.isFinite(raw.usage_count) ? raw.usage_count : 0,
		last_used_at: typeof raw?.last_used_at === 'string' ? raw.last_used_at : null,
		updated_at: typeof raw?.updated_at === 'string' ? raw.updated_at : null,
	}
}

/**
 * The template library file, seeded once on first access.
 *
 * Reads are cheap (one small JSON file); a missing file is created with the
 * three starter templates. An unreadable or corrupt file is reported, never
 * silently replaced.
 */
export class TemplateStore {
	#dataDir
	#file
	#logger
	#now
	#state = null

	/**
	 * @param {{dataDir: string, logger?: object, now?: () => Date}} options - store options.
	 */
	constructor(options = {}) {
		this.#dataDir = options.dataDir
		this.#file = templatesPath(options.dataDir)
		this.#logger = options.logger ?? console
		this.#now = options.now ?? (() => new Date())
	}

	/** @returns {string} the template file path. */
	get filePath() {
		return this.#file
	}

	/**
	 * Load (and seed on first use) the library.
	 * @returns {Promise<{meta: object, templates: object[]}>} the state.
	 */
	async load() {
		if (this.#state !== null) return this.#state
		const exists = await stat(this.#file).then(() => true, () => false)
		if (!exists) {
			this.#state = {
				meta: { schema: TEMPLATES_SCHEMA, updated_at: toLocalIso(this.#now()) },
				templates: TEMPLATE_SEEDS.map((seed, index) => normalizeTemplate({ ...seed, updated_at: toLocalIso(this.#now()) }, index)),
			}
			await this.#write(this.#state)
			this.#logger?.info?.(`task-hub: 初始化 ${this.#file}（${this.#state.templates.length} 个种子模板）`)
			return this.#state
		}
		const raw = await readFile(this.#file, 'utf8')
		let parsed
		try {
			parsed = JSON.parse(raw)
		} catch (error) {
			throw new Error(`task-hub: ${this.#file} 不是合法 JSON：${error.message}`)
		}
		if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.templates)) {
			throw new Error(`task-hub: ${this.#file} 缺少 templates 数组`)
		}
		this.#state = {
			meta: parsed.meta !== null && typeof parsed.meta === 'object' ? parsed.meta : { schema: TEMPLATES_SCHEMA },
			templates: parsed.templates.map((template, index) => normalizeTemplate(template, index)),
		}
		return this.#state
	}

	/**
	 * The templates as deep copies.
	 * @returns {Promise<object[]>} the templates.
	 */
	async list() {
		const state = await this.load()
		return structuredClone(state.templates)
	}

	/**
	 * Persist a new template list (used by future editing UI).
	 * @param {object[]} templates - the templates.
	 * @returns {Promise<object[]>} the stored templates.
	 */
	async save(templates) {
		const stamp = toLocalIso(this.#now())
		const state = {
			meta: { schema: TEMPLATES_SCHEMA, updated_at: stamp },
			templates: (Array.isArray(templates) ? templates : []).map((template, index) => normalizeTemplate({ ...template, updated_at: stamp }, index)),
		}
		await this.#write(state)
		this.#state = state
		return structuredClone(state.templates)
	}

	/**
	 * Atomic write: tmp → copyFile → unlink (same reasoning as `lib/store.js`).
	 * @param {object} state - the state to persist.
	 * @returns {Promise<void>}
	 */
	async #write(state) {
		await mkdir(this.#dataDir, { recursive: true })
		const tmp = `${this.#file}.tmp`
		await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
		try {
			await copyFile(tmp, this.#file)
		} catch (error) {
			await unlink(tmp).catch(() => {})
			throw error
		}
		await unlink(tmp).catch(() => {})
	}
}

/** Hard cap of one suggestion title, in characters (after normalization). */
export const HISTORY_TITLE_MAX = 60

/** Default number of history-sourced suggestions. */
export const HISTORY_LIMIT = 8

/** Duration assumed for a suggestion without a `typicalDays` (history items). */
export const ESTIMATED_TYPICAL_DAYS = 2

/** Leading list numbering: `1. ` / `2、` / `3) ` / `4）`. */
const LIST_NUMBERING = /^\d+[.、)）]\s*/

/** Trailing colon (ASCII or full-width). */
const TRAILING_COLON = /[:：]+$/

/**
 * Project-code prefix of a title (`a100 report…`, `7139x，scc…`). The code is
 * an ASCII alphanumerical token of 2..8 characters that MUST contain a digit,
 * followed by whitespace or one of the listed separators. A digitless English
 * word at the start of a title is NOT a project code and stays untouched.
 */
const PROJECT_PREFIX = /^\s*(?=[A-Za-z]*\d)[A-Za-z0-9]{2,8}\s*(?:[:：,，、\-—]\s*|\s+)/

/**
 * Drop a leading project number from a historical title.
 * @param {string} text - the candidate title.
 * @returns {string} the stripped title, or the input when nothing would remain.
 */
export function stripProjectPrefix(text) {
	const stripped = text.replace(PROJECT_PREFIX, '')
	return stripped.trim().length === 0 ? text : stripped
}

/**
 * Turn a historical task title into a suggestion title, or `null` when the
 * title is not really a task title (an image embed, a file path, punctuation,
 * or a pasted paragraph).
 *
 * Only the first line is considered: multi-line entries are judged by their
 * leading line. A leading project code is dropped (so `a100 最终的分析报告`
 * and `最终的分析报告` are one suggestion), leading list numbering and a trailing
 * colon are removed and whitespace is collapsed.
 *
 * @param {unknown} title - the stored task title.
 * @returns {string|null} the normalized title, or null when it must be dropped.
 */
export function normalizeHistoryTitle(title) {
	if (typeof title !== 'string') return null
	const firstLine = title.replace(/\r\n?/g, '\n').split('\n')[0]
	const withoutPrefix = firstLine.replace(PROJECT_PREFIX, '')
	// A project code on its own IS the title, so keep it instead of blanking
	// the entry.
	const prefixOnly = withoutPrefix.trim().length === 0
	let text = (prefixOnly ? firstLine : withoutPrefix).trim()
	// Image embeds, absolute Windows paths and POSIX paths are not task titles.
	if (text.startsWith('![[')) return null
	if (/^[A-Za-z]:[\\/]/.test(text) || text.startsWith('/')) return null
	text = text.replace(LIST_NUMBERING, '').replace(/\s+/g, ' ').trim()
	text = text.replace(TRAILING_COLON, '').trim()
	if (text.length === 0) return null
	// Pure digits or pure punctuation carry no meaning (unless the whole title
	// was a project number, which the user asked to keep).
	if (!prefixOnly) {
		if (/^\d+$/.test(text)) return null
		if (!/[\p{L}\p{N}]/u.test(text)) return null
	}
	if (text.length > HISTORY_TITLE_MAX) return null
	return text
}

/**
 * Days a suggestion is expected to take: its own `typicalDays`, or the estimate
 * for history items.
 * @param {{typicalDays: number|null}} item - the suggestion.
 * @returns {number} the estimate in days (>= 1).
 */
function estimateDays(item) {
	return typeof item.typicalDays === 'number' && Number.isFinite(item.typicalDays) && item.typicalDays > 0
		? item.typicalDays
		: ESTIMATED_TYPICAL_DAYS
}

/**
 * Whole days from `now` to a deadline.
 * @param {unknown} deadline - ISO timestamp.
 * @param {() => Date} now - clock.
 * @returns {number|null} days (>= 1), or null when absent/invalid.
 */
export function windowDaysOf(deadline, now = () => new Date()) {
	if (typeof deadline !== 'string' || deadline.trim().length === 0) return null
	const target = Date.parse(deadline)
	if (!Number.isFinite(target)) return null
	return Math.max(1, Math.round((target - now().getTime()) / 86_400_000))
}

/**
 * Spread `window` whole days over `weights` so the sum is exactly `window`.
 *
 * Largest-remainder allocation; when the window can hold one day per item every
 * item gets at least one day, otherwise (window shorter than the item count) the
 * days are compressed proportionally, some reaching zero.
 *
 * @param {number[]} weights - relative durations (all > 0).
 * @param {number} window - target total in days (>= 1).
 * @returns {number[]} one day count per weight.
 */
export function allocateDays(weights, window) {
	if (weights.length === 0) return []
	const total = weights.reduce((sum, value) => sum + value, 0)
	const days = weights.map((value) => (total > 0 ? Math.floor((window * value) / total) : 0))
	let assigned = days.reduce((sum, value) => sum + value, 0)
	const fractions = weights
		.map((value, index) => ({ index, fraction: (total > 0 ? (window * value) / total : 0) - days[index] }))
		.sort((a, b) => b.fraction - a.fraction)
	let step = 0
	while (assigned < window && step < window * weights.length + weights.length) {
		days[fractions[step % fractions.length].index] += 1
		assigned += 1
		step += 1
	}
	// Give every item at least one day when the window has room for it.
	if (window >= weights.length) {
		for (let index = 0; index < days.length; index++) {
			while (days[index] === 0) {
				let donor = -1
				for (let candidate = 0; candidate < days.length; candidate++) {
					if (candidate === index || days[candidate] <= 1) continue
					if (donor < 0 || days[candidate] > days[donor]) donor = candidate
				}
				if (donor < 0) break
				days[donor] -= 1
				days[index] += 1
			}
		}
	}
	return days
}

/**
 * Force the day list to add up to `window`.
 *
 * A one-day rounding error lands on the LAST item (the specified behaviour);
 * a bigger drift (many items × 0.x days) is spread one day at a time, starting
 * with the smallest items, so one task does not absorb the whole error.
 *
 * @param {number[]} days - the rounded durations.
 * @param {number} window - target total.
 * @returns {number[]|null} the adjusted list, or null when the list cannot reach the window.
 */
function settleDays(days, window) {
	let residual = window - days.reduce((sum, value) => sum + value, 0)
	if (residual === 0) return days
	const last = days.length - 1
	if (Math.abs(residual) === 1) {
		const adjusted = days[last] + residual
		if (adjusted >= 1) {
			days[last] = adjusted
			return days
		}
		return null
	}
	for (let pass = 0; pass < days.length * 4 && residual !== 0; pass++) {
		const order = days.map((value, index) => ({ index, value })).sort((a, b) => (residual > 0 ? a.value - b.value : b.value - a.value))
		let moved = false
		for (const { index } of order) {
			if (residual === 0) break
			if (residual > 0) {
				days[index] += 1
				residual -= 1
				moved = true
			} else if (days[index] > 1) {
				days[index] -= 1
				residual += 1
				moved = true
			}
		}
		if (!moved) break
	}
	return residual === 0 ? days : null
}

/**
 * Scale every suggestion's duration so the whole list fits a project window.
 *
 * @param {Array<{typicalDays: number|null}>} items - suggestions.
 * @param {{deadline?: string, now?: () => Date}} [options] - window inputs.
 * @returns {{items: object[], windowDays: number|null, scale: number|null}} items carrying `scaledDays`, the window and `k`.
 */
export function scaleSuggestionDays(items, options = {}) {
	const now = options.now ?? (() => new Date())
	const windowDays = windowDaysOf(options.deadline, now)
	const plain = items.map((item) => ({ ...item, scaledDays: item.typicalDays ?? null }))
	if (windowDays === null) return { items: plain, windowDays: null, scale: null }
	const raw = items.map(estimateDays)
	const rawSum = raw.reduce((sum, value) => sum + value, 0)
	if (rawSum <= 0) return { items: plain, windowDays, scale: null }
	const scale = windowDays / rawSum
	const rounded = raw.map((days) => Math.max(1, Math.round(days * scale)))
	const settled = settleDays(rounded, windowDays) ?? allocateDays(raw, windowDays)
	return {
		items: items.map((item, index) => ({ ...item, scaledDays: settled[index] })),
		windowDays,
		scale,
	}
}

/**
 * Suggest a task list for a new project, purely locally.
 *
 * History suggestions are filtered to plausible task titles
 * ({@link normalizeHistoryTitle}), deduped after normalization (frequencies
 * accumulate) and capped at {@link HISTORY_LIMIT} items, most frequent first.
 * Template items are passed through untouched.
 *
 * When `deadline` is given, each item's duration is scaled so the whole list
 * fits the window ({@link scaleSuggestionDays}); `typicalDays` keeps the
 * original value and `scaledDays` carries the adjusted one.
 *
 * @param {object} options - inputs.
 * @param {object[]} options.templates - template records.
 * @param {object[]} options.tasks - existing tasks (history).
 * @param {object[]} options.projects - project list (kind lookup).
 * @param {string} [options.kind] - target project kind; templates are filtered by it.
 * @param {string} [options.projectName] - when a project with this name already exists, its task titles are not suggested again.
 * @param {number} [options.limit] - history item cap (default 8).
 * @param {string} [options.deadline] - ISO deadline; enables duration scaling.
 * @param {() => Date} [options.now] - injectable clock for the window.
 * @returns {{items: Array<{title: string, priority: string, typicalDays: number|null, scaledDays: number|null, sourceRef: string}>, windowDays: number|null, scale: number|null}} the suggestions and the scaling that was applied.
 */
export function buildSuggestions(options = {}) {
	const templates = Array.isArray(options.templates) ? options.templates : []
	const tasks = Array.isArray(options.tasks) ? options.tasks : []
	const projects = Array.isArray(options.projects) ? options.projects : []
	const kind = typeof options.kind === 'string' && options.kind.length > 0 ? options.kind : null
	const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : HISTORY_LIMIT

	const projectKind = new Map(projects.map((project) => [project.id, project.kind]))
	const existing = new Set()
	if (typeof options.projectName === 'string' && options.projectName.length > 0) {
		const target = projects.find((project) => project.name === options.projectName)
		if (target !== undefined) {
			for (const task of tasks) {
				if (!(task.projects ?? []).includes(target.id)) continue
				const normalized = normalizeHistoryTitle(task.title)
				if (normalized !== null) existing.add(titleKey(normalized))
			}
		}
	}

	const items = []
	const seen = new Set()
	const push = (item) => {
		const key = titleKey(item.title)
		if (seen.has(key) || existing.has(key)) return false
		seen.add(key)
		items.push(item)
		return true
	}

	// ① templates of the requested kind (never normalized or filtered).
	for (const template of templates) {
		if (kind !== null && template.kind !== kind) continue
		for (const item of template.items ?? []) {
			push({
				title: item.title,
				priority: item.default_priority ?? 'P1',
				typicalDays: typeof item.typical_days === 'number' ? item.typical_days : null,
				sourceRef: `template:${template.id}`,
			})
		}
	}

	// ② historical titles of projects with the same kind, most frequent first.
	const history = new Map()
	for (const task of tasks) {
		const matching = (task.projects ?? []).some((id) => projectKind.get(id) === kind)
		if (kind !== null && !matching) continue
		const normalized = normalizeHistoryTitle(task.title)
		if (normalized === null) continue
		const entry = history.get(normalized)
		if (entry === undefined) history.set(normalized, { title: normalized, count: 1, priorities: [task.priority] })
		else {
			entry.count += 1
			entry.priorities.push(task.priority)
		}
	}
	const ranked = [...history.values()].sort((a, b) => (
		b.count === a.count ? a.title.localeCompare(b.title) : b.count - a.count
	))
	let added = 0
	for (const entry of ranked) {
		if (added >= limit) break
		const priorityCount = entry.priorities.reduce((map, priority) => {
			map[priority] = (map[priority] ?? 0) + 1
			return map
		}, {})
		const priority = Object.entries(priorityCount).sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'P1'
		if (push({ title: entry.title, priority, typicalDays: null, sourceRef: `history:${entry.count}` })) added += 1
	}

	return scaleSuggestionDays(items, { deadline: options.deadline, now: options.now })
}
