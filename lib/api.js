/**
 * The REST surface the panel talks to.
 *
 * Trust model is copied from the proven `@local/vault-browser` route: a custom
 * request header, a loopback peer, and the browser's same-origin fetch marker.
 * Every route answers the panel with `{ok:true, …}` or `{ok:false, error}`
 * (HTTP 200 for application errors, so the client branches on `ok`).
 *
 * Routes (IMPL-CONTRACT §3), all under `/api/local/task-hub`:
 *   GET  /state              full snapshot for the first paint
 *   POST /task               create (same input as the `task_add` tool)
 *   POST /task/update        patch one task
 *   POST /task/complete      complete with/without evidence
 *   POST /task/attachment    upload one image attachment ({id, name, data})
 *   POST /task/attachment/remove  drop one attachment ({id, attachmentId})
 *   GET  /attachment?id&file serve one stored attachment byte stream
 *   GET  /candidates         read-only intake candidates (?source=all|notes|daily)
 *   POST /candidates/commit  create the ticked candidates
 *   GET  /patrol             run one patrol pass and return the new alerts
 *   GET  /report/weekly      weekly activity report (?weeks=4)
 *   GET  /duplicates         suspected duplicate pairs (?limit=50)
 *   POST /projects/update    patch one project (name/kind/deadline/notes/status)
 *   GET  /templates          the experience-template library
 *   POST /templates          replace the library
 *   GET  /templates/scan     read-only scan for template candidates
 *   POST /templates/apply    persist reviewed candidates
 *   POST /search/ai          token search across every task (local, no model)
 */

import path from 'node:path'
import { readFile, writeFile } from 'node:fs/promises'

import { collectCandidates, commitCandidates } from './collect.js'
import { buildSuggestions, dueAfterDays } from './projects.js'
import { buildWeeklyReport, clampWeeks } from './report.js'
import { DUPLICATE_LIMIT_DEFAULT, findDuplicatePairs } from './duplicates.js'
import { applyTemplateCandidates, publicTemplate, scanTemplateCandidates, validateTemplateList } from './templates-scan.js'
import { attachmentExtOf, compareTasks, isOpenTask, isSameLocalDay, resolveAddStatus, sortProjects, TASK_STATUSES } from './store.js'
import { runSearch } from './search.js'

/** Mount point of every task-hub route. */
export const API_BASE = '/api/local/task-hub'

/** Required custom header (the panel sends `1`). */
export const TRUST_HEADER = 'x-task-hub'

/** Request body cap for POST routes. */
export const MAX_BODY_BYTES = 512 * 1024

/**
 * Body cap for `POST /task/attachment` only: a 10MB image survives the ~33%
 * base64 inflation, every other route keeps the small default cap.
 */
export const MAX_ATTACHMENT_BODY_BYTES = 15 * 1024 * 1024

/** Content types served by `GET /attachment`, by stored extension. */
const ATTACHMENT_MIME = Object.freeze({
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp',
	bmp: 'image/bmp',
})

/** Read one header, tolerating the array form. @param {object} request - IncomingMessage. @param {string} name - lowercase header name. @returns {string|undefined} */
function header(request, name) {
	const value = request.headers?.[name]
	return Array.isArray(value) ? value[0] : value
}

/**
 * Whether an address is a loopback name/address.
 * @param {string|undefined} value - socket remote address or hostname.
 * @returns {boolean} loopback?
 */
export function isLoopbackAddress(value) {
	const address = value?.toLowerCase().replace(/^\[|\]$/g, '')
	return (
		address === 'localhost' ||
		address === 'localhost.' ||
		address === '::1' ||
		address?.startsWith('127.') === true ||
		address?.startsWith('::ffff:127.') === true
	)
}

/**
 * Apply the full trust check to one request.
 * @param {object} request - IncomingMessage.
 * @returns {boolean} whether the request may be served.
 */
export function isTrustedRequest(request) {
	if (header(request, TRUST_HEADER) !== '1') return false
	if (!isLoopbackAddress(request.socket?.remoteAddress)) return false
	const site = header(request, 'sec-fetch-site')
	if (site !== undefined && site !== 'same-origin') return false
	const host = header(request, 'host')
	if (host === undefined || host === '') return false
	const origin = header(request, 'origin')
	if (origin === undefined || origin === '') {
		try {
			return isLoopbackAddress(new URL(`http://${host}`).hostname)
		} catch {
			return false
		}
	}
	try {
		const url = new URL(origin)
		return (
			(url.protocol === 'http:' || url.protocol === 'https:') &&
			isLoopbackAddress(url.hostname) &&
			url.host === host
		)
	} catch {
		return false
	}
}

/** Write one JSON response. @param {object} response - ServerResponse. @param {number} status - HTTP status. @param {unknown} value - body. @returns {void} */
function json(response, status, value) {
	response.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'cache-control': 'no-store',
	})
	response.end(JSON.stringify(value))
}

/** Build a coded error. @param {string} code - stable reason. @param {string} message - message. @returns {Error} */
function fail(code, message) {
	const error = new Error(message)
	error.code = code
	return error
}

/**
 * Read and parse a JSON request body.
 * @param {object} request - IncomingMessage.
 * @param {number} [maxBytes] - body cap override (attachment uploads).
 * @returns {Promise<object>} the parsed body (never null).
 */
export async function readJsonBody(request, maxBytes = MAX_BODY_BYTES) {
	const chunks = []
	let size = 0
	for await (const chunk of request) {
		size += chunk.length
		if (size > maxBytes) throw fail('body-too-large', `task-hub: 请求体超过 ${maxBytes} 字节`)
		chunks.push(chunk)
	}
	const text = Buffer.concat(chunks).toString('utf8').trim()
	if (text.length === 0) return {}
	try {
		const parsed = JSON.parse(text)
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
			throw fail('invalid-json', 'task-hub: 请求体必须是 JSON 对象')
		}
		return parsed
	} catch (error) {
		if (error.code !== undefined) throw error
		throw fail('invalid-json', `task-hub: 请求体不是合法 JSON：${error.message}`)
	}
}

// --- pure view helpers (unit-tested without a server) ----------------------

/**
 * Group tasks by status, in board order.
 * @param {object[]} tasks - tasks.
 * @returns {Record<string, object[]>} status → sorted tasks.
 */
export function groupByStatus(tasks) {
	const groups = {}
	for (const status of TASK_STATUSES) groups[status] = []
	for (const task of tasks) {
		if (groups[task.status] === undefined) groups[task.status] = []
		groups[task.status].push(task)
	}
	for (const status of Object.keys(groups)) groups[status].sort(compareTasks)
	return groups
}

/**
 * Project one task list onto project columns; a task in several projects
 * appears in each column but is still one object.
 * @param {object[]} tasks - tasks.
 * @param {object[]} projects - project list.
 * @returns {{columns: object[], unassigned: object[]}} the columns.
 */
export function groupByProject(tasks, projects) {
	const columns = projects.map((project) => ({
		projectId: project.id,
		name: project.name,
		kind: project.kind,
		status: project.status,
		color: project.color,
		deadline: project.deadline ?? null,
		tasks: tasks.filter((task) => Array.isArray(task.projects) && task.projects.includes(project.id)).sort(compareTasks),
	}))
	return {
		columns,
		unassigned: tasks.filter((task) => !Array.isArray(task.projects) || task.projects.length === 0).sort(compareTasks),
	}
}

/**
 * Cross-project aggregation buckets.
 * @param {object[]} tasks - tasks.
 * @param {Date} [now] - reference instant.
 * @returns {{overdue: object[], today: object[], doing: object[], week: object[], unverified: object[]}} the buckets.
 */
export function aggregateBuckets(tasks, now = new Date()) {
	const startOfTomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime()
	const horizon = now.getTime() + 7 * 86_400_000
	const open = tasks.filter(isOpenTask)
	return {
		overdue: open.filter((task) => typeof task.due === 'string' && Date.parse(task.due) < now.getTime()).sort(compareTasks),
		today: open.filter((task) => isSameLocalDay(task.due, now)).sort(compareTasks),
		doing: tasks.filter((task) => task.status === 'doing').sort(compareTasks),
		week: open.filter((task) => {
			if (typeof task.due !== 'string') return false
			const due = Date.parse(task.due)
			return due >= startOfTomorrow && due <= horizon
		}).sort(compareTasks),
		unverified: tasks.filter((task) => task.status === 'unverified').sort(compareTasks),
	}
}

/**
 * Schedule view: overdue, the next seven local days, and no-due tasks.
 * @param {object[]} tasks - tasks.
 * @param {Date} [now] - reference instant.
 * @returns {{overdue: object[], days: Array<{date: string, label: string, weekday: number, tasks: object[]}>, nodue: object[]}} the buckets.
 */
export function scheduleBuckets(tasks, now = new Date()) {
	const open = tasks.filter(isOpenTask)
	const dayKey = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
	const labels = ['今天', '明天']
	const days = []
	for (let offset = 0; offset < 7; offset++) {
		const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset)
		const key = dayKey(day)
		days.push({
			date: key,
			label: labels[offset] ?? `周${['日', '一', '二', '三', '四', '五', '六'][day.getDay()]}`,
			weekday: day.getDay(),
			tasks: open.filter((task) => typeof task.due === 'string' && dayKey(new Date(task.due)) === key).sort(compareTasks),
		})
	}
	return {
		overdue: open.filter((task) => typeof task.due === 'string' && Date.parse(task.due) < now.getTime()).sort(compareTasks),
		days,
		nodue: open.filter((task) => task.due === null || task.due === undefined).sort(compareTasks),
	}
}

/**
 * Badge / first-paint counters.
 * @param {object[]} tasks - tasks.
 * @param {Date} [now] - reference instant.
 * @returns {{due: number, overdue: number, doing: number, waiting: number, unverified: number, open: number}} the counts.
 */
export function todayCounts(tasks, now = new Date()) {
	const open = tasks.filter(isOpenTask)
	return {
		due: open.filter((task) => isSameLocalDay(task.due, now)).length,
		overdue: open.filter((task) => typeof task.due === 'string' && Date.parse(task.due) < now.getTime()).length,
		doing: tasks.filter((task) => task.status === 'doing').length,
		waiting: tasks.filter((task) => task.status === 'waiting').length,
		unverified: tasks.filter((task) => task.status === 'unverified').length,
		open: open.length,
	}
}

/**
 * Build the `/state` payload.
 * @param {{meta: object, projects: object[], tasks: object[]}} state - store snapshot.
 * @param {Date} [now] - reference instant.
 * @returns {object} the payload.
 */
export function buildStateView(state, now = new Date()) {
	return {
		meta: state.meta,
		// Board rows follow the explicit project order, never the file order.
		projects: sortProjects(state.projects),
		tasks: [...state.tasks].sort(compareTasks),
		today: todayCounts(state.tasks, now),
	}
}

// --- routing --------------------------------------------------------------

/**
 * Handle one task-hub HTTP request.
 * @param {object} deps - injected collaborators.
 * @param {object} deps.store - the store.
 * @param {object} deps.patrol - the patrol.
 * @param {object} [deps.templates] - template library (`templates.json`).
 * @param {object} [deps.config] - effective row config.
 * @param {{info?: Function, warn?: Function, error?: Function}} [deps.logger] - logger.
 * @param {() => Date} [deps.now] - injectable clock.
 * @param {{info?: Function, warn?: Function, error?: Function}} [deps.logger] - logger.
 * @param {() => Date} [deps.now] - injectable clock.
 * @param {object} request - IncomingMessage.
 * @param {object} response - ServerResponse.
 * @returns {Promise<void>}
 */
export async function handleApiRequest(deps, request, response) {
	const logger = deps.logger ?? console
	const now = deps.now ?? (() => new Date())
	try {
		if (!isTrustedRequest(request)) return json(response, 403, { ok: false, error: 'forbidden' })
		const url = new URL(request.url ?? '/', 'http://localhost')
		const route = url.pathname.startsWith(API_BASE)
			? (url.pathname.slice(API_BASE.length) || '/')
			: '/'
		const method = (request.method ?? 'GET').toUpperCase()
		const isRead = method === 'GET' || method === 'HEAD'

		// Read routes must reflect the file, not a possibly stale in-memory
		// snapshot: a hot reload can leave an OLD fiber holding this prefix route
		// (webServer never frees it), and that old handler keeps an old store
		// instance. Refreshing here makes every read converge on the file even
		// while a leaked handler is still serving.
		if (isRead) {
			try {
				await deps.store.refreshFromDiskIfChanged?.()
			} catch (error) {
				logger?.warn?.(`task-hub: 读路由刷新 tasks.json 失败（继续用内存快照）：${error instanceof Error ? error.message : String(error)}`)
			}
		}

		if (route === '/state') {
			if (!isRead) return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const view = buildStateView(deps.store.read(), now())
			return json(response, 200, { ok: true, ...view, patrol: deps.patrol?.state?.() ?? null, recovery: deps.store.recovery })
		}

		// Quick-add intent channel for the global hotkey helper: the helper focuses
		// the DSH window and stamps a small intent file (direct file write — its HTTP
		// and cross-directory writes are blocked by the app's restricted token);
		// the panel polls GET to open the new-task drawer.
		const quickAddIntentPath = typeof deps.quickAddIntentPath === 'string' && deps.quickAddIntentPath !== ''
			? deps.quickAddIntentPath
			: path.join(deps.config?.dataDir ?? '', '.quickadd-intent')
		if (route === '/quickadd') {
			if (isRead) {
				let at = typeof deps.quickAdd?.at === 'number' ? deps.quickAdd.at : 0
				try {
					const text = (await readFile(quickAddIntentPath, 'utf8')).trim()
					const parsed = Number.parseInt(text, 10)
					if (Number.isSafeInteger(parsed) && parsed > at) at = parsed
				} catch {
					// missing/unreadable intent file → in-memory value only
				}
				return json(response, 200, { ok: true, at })
			}
			if (method !== 'POST') return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const at = now().getTime()
			if (deps.quickAdd !== null && typeof deps.quickAdd === 'object') deps.quickAdd.at = at
			try {
				await writeFile(quickAddIntentPath, String(at), 'utf8')
			} catch {
				// best effort: the in-memory value still serves this DSH run
			}
			return json(response, 200, { ok: true, at })
		}

		// Token search across every task (done included), fully local: the
		// panel's instant fuzzy search stays client-side.
		if (route === '/search/ai') {
			if (method !== 'POST') return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const body = await readJsonBody(request)
			const state = deps.store.read()
			const result = await runSearch({
				query: typeof body.query === 'string' ? body.query : '',
				tasks: state.tasks,
				projects: state.projects,
			})
			if (result.ok !== true) {
				return json(response, 200, { ok: false, error: result.error, ...(result.message === undefined ? {} : { message: result.message }) })
			}
			return json(response, 200, { ok: true, results: result.results })
		}

		if (route === '/task') {
			if (method !== 'POST') return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const body = await readJsonBody(request)
			// `waiting_on` without a status means "waiting"; an orphan reason on a
			// non-waiting card is dropped instead of stored.
			const resolved = resolveAddStatus(body.status, body.waiting_on)
			const { task, conflict } = await deps.store.addTask({
				...body,
				status: resolved.status,
				waiting_on: resolved.waiting_on ?? undefined,
				source: body.source ?? { type: 'chat', ref: 'panel' },
			})
			return json(response, 200, { ok: true, task, conflict })
		}

		if (route === '/task/update') {
			if (method !== 'POST') return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const body = await readJsonBody(request)
			if (typeof body.id !== 'string') throw fail('invalid-input', 'task-hub: 缺少 id')
			const { task, conflict } = await deps.store.updateTask(body.id, body.patch ?? {})
			return json(response, 200, { ok: true, task, conflict })
		}

		if (route === '/task/complete') {
			if (method !== 'POST') return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const body = await readJsonBody(request)
			if (typeof body.id !== 'string') throw fail('invalid-input', 'task-hub: 缺少 id')
			const { task, spawned, unlocked, cascaded, conflict } = await deps.store.completeTask(body.id, body.evidence)
			return json(response, 200, { ok: true, task, spawned, unlocked, cascaded, conflict })
		}

		// --- image attachments (binary files beside tasks.json) --------------
		if (route === '/task/attachment') {
			if (method !== 'POST') return json(response, 405, { ok: false, error: 'method-not-allowed' })
			// Only this route gets the relaxed cap: a 10MB image needs ~13.3MB
			// of base64; everything else keeps the small default.
			const body = await readJsonBody(request, MAX_ATTACHMENT_BODY_BYTES)
			if (typeof body.id !== 'string') throw fail('invalid-input', 'task-hub: 缺少 id')
			const { attachment, task, deduped, conflict } = await deps.store.addAttachment(body.id, {
				name: body.name,
				data: body.data,
				linkIntoDetail: body.linkIntoDetail !== false,
			})
			return json(response, 200, { ok: true, attachment, task, deduped, conflict })
		}

		if (route === '/task/attachment/remove') {
			if (method !== 'POST') return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const body = await readJsonBody(request)
			if (typeof body.id !== 'string') throw fail('invalid-input', 'task-hub: 缺少 id')
			const { removed, task } = await deps.store.removeAttachment(body.id, body.attachmentId)
			return json(response, 200, { ok: true, removed, task })
		}

		// GET /attachment?id=<taskId>&file=<stored name> — the one binary route.
		// The file must be referenced by that task's attachments AND resolve
		// inside the attachments directory, so `../tasks.json` never opens.
		if (route === '/attachment') {
			if (!isRead) return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const taskId = url.searchParams.get('id') ?? ''
			const file = url.searchParams.get('file') ?? ''
			const task = deps.store.getTask(taskId)
			const referenced = task !== undefined && Array.isArray(task.attachments)
				&& task.attachments.some((att) => att !== null && typeof att === 'object' && att.file === file)
			const anchor = path.join(deps.store.dataDir, 'attachments')
			const absPath = path.resolve(deps.store.dataDir, ...file.split('/'))
			const inside = absPath !== anchor && absPath.startsWith(anchor + path.sep)
			if (!referenced || !inside) {
				return json(response, 404, { ok: false, error: 'attachment-not-found' })
			}
			const ext = attachmentExtOf(file)
			const mime = ATTACHMENT_MIME[ext]
			const buffer = await readFile(absPath).catch(() => null)
			if (buffer === null || mime === undefined) {
				return json(response, 404, { ok: false, error: 'attachment-not-found' })
			}
			response.writeHead(200, { 'content-type': mime, 'cache-control': 'private, max-age=86400' })
			response.end(buffer)
			return
		}

		if (route === '/report/weekly') {
			if (!isRead) return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const state = deps.store.read()
			const requested = url.searchParams.get('weeks')
			const weeks = requested === null ? (deps.config?.reportWeeks ?? 4) : clampWeeks(requested)
			const report = buildWeeklyReport({
				tasks: state.tasks,
				projects: state.projects,
				weeks,
				now: deps.now,
			})
			return json(response, 200, { ok: true, ...report })
		}

		if (route === '/duplicates') {			if (!isRead) return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const state = deps.store.read()
			const requested = url.searchParams.get('limit')
			const limit = requested === null ? (deps.config?.duplicateLimit ?? DUPLICATE_LIMIT_DEFAULT) : Number(requested)
			const found = findDuplicatePairs({
				tasks: state.tasks,
				limit: Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : DUPLICATE_LIMIT_DEFAULT,
				now: deps.now,
			})
			return json(response, 200, { ok: true, pairs: found.pairs, scanned: found.scanned })
		}

		if (route === '/projects/update') {
			if (method !== 'POST') return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const body = await readJsonBody(request)
			if (typeof body.id !== 'string' || body.id.length === 0) throw fail('invalid-input', 'task-hub: 缺少项目 id')
			const result = await deps.store.projects('update', {
				id: body.id,
				name: body.name,
				kind: body.kind,
				deadline: body.deadline,
				started_at: Object.hasOwn(body, 'started_at') ? body.started_at : body.startedAt,
				notes: body.notes,
				color: body.color,
				status: body.status,
			})
			return json(response, 200, { ok: true, project: result.updated, projects: result.projects })
		}

		if (route === '/templates') {
			if (deps.templates === undefined || deps.templates === null) {
				return json(response, 200, { ok: false, error: 'templates-unavailable' })
			}
			if (isRead) {
				const list = await deps.templates.list()
				return json(response, 200, { ok: true, templates: list.map(publicTemplate) })
			}
			if (method !== 'POST') return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const body = await readJsonBody(request)
			const cleaned = validateTemplateList(body.templates)
			const stored = await deps.templates.save(cleaned)
			return json(response, 200, { ok: true, templates: stored.map(publicTemplate) })
		}

		if (route === '/templates/scan') {
			if (!isRead) return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const state = deps.store.read()
			const scanned = await scanTemplateCandidates({
				skillsDir: deps.config?.skillsDir,
				skillsWhitelist: deps.config?.skillsWhitelist,
				methodologyDirs: deps.config?.methodologyDirs,
				methodologyWhitelist: deps.config?.methodologyWhitelist,
				tasks: state.tasks,
				projects: state.projects,
			})
			return json(response, 200, {
				ok: true,
				candidates: scanned.candidates,
				scannedSkills: scanned.scannedSkills,
				sourceBreakdown: scanned.sourceBreakdown,
			})
		}

		if (route === '/templates/apply') {
			if (deps.templates === undefined || deps.templates === null) {
				return json(response, 200, { ok: false, error: 'templates-unavailable' })
			}
			if (method !== 'POST') return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const body = await readJsonBody(request)
			const merge = body.merge === 'merge' ? 'merge' : 'new'
			const current = await deps.templates.list()
			const applied = applyTemplateCandidates({ templates: current, candidates: body.candidates, merge, now: deps.now })
			if (applied.applied === 0) {
				return json(response, 200, { ok: false, error: '没有可应用的候选（name/items 为空）', templates: current.map(publicTemplate), applied: 0 })
			}
			const stored = await deps.templates.save(applied.templates)
			return json(response, 200, { ok: true, templates: stored.map(publicTemplate), applied: applied.applied })
		}

		if (route === '/candidates') {
			if (!isRead) return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const source = url.searchParams.get('source') ?? 'all'
			const collected = await collectCandidates({
				store: deps.store,
				source,
				taskNotesDir: deps.config?.taskNotesDir,
				dailyFile: deps.config?.dailyFile,
			})
			return json(response, 200, collected)
		}

		if (route === '/candidates/commit') {
			if (method !== 'POST') return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const body = await readJsonBody(request)
			const committed = await commitCandidates({
				store: deps.store,
				keys: body.keys ?? [],
				source: body.source ?? 'all',
				taskNotesDir: deps.config?.taskNotesDir,
				dailyFile: deps.config?.dailyFile,
			})
			return json(response, 200, committed)
		}

		if (route === '/patrol') {
			if (!isRead) return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const result = await deps.patrol.run()
			return json(response, 200, { ok: true, ...result, patrol: deps.patrol.state() })
		}

		// --- project creation, suggestions and bootstrap ---------------------
		if (route === '/projects') {
			if (method !== 'POST') return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const body = await readJsonBody(request)
			const result = await deps.store.projects('add', {
				name: body.name,
				kind: body.kind,
				deadline: body.deadline,
				color: body.color,
				notes: body.notes,
				order: body.order,
				started_at: body.started_at ?? body.startedAt,
				template_source: body.templateSource ?? body.template_source,
			})
			return json(response, 200, { ok: true, project: result.created })
		}

		if (route === '/projects/suggestions') {
			if (!isRead) return json(response, 405, { ok: false, error: 'method-not-allowed' })
			if (deps.templates === undefined || deps.templates === null) {
				return json(response, 200, { ok: false, error: 'templates-unavailable' })
			}
			const kind = url.searchParams.get('kind') ?? undefined
			const name = url.searchParams.get('name') ?? undefined
			const deadline = url.searchParams.get('deadline') ?? undefined
			const templates = await deps.templates.list()
			const state = deps.store.read()
			const scaled = buildSuggestions({
				templates,
				tasks: state.tasks,
				projects: state.projects,
				kind,
				projectName: name,
				deadline,
				now: deps.now,
			})
			return json(response, 200, {
				ok: true,
				items: scaled.items,
				windowDays: scaled.windowDays,
				scale: scaled.scale === null ? null : Math.round(scaled.scale * 1000) / 1000,
			})
		}

		if (route === '/projects/bootstrap') {
			if (method !== 'POST') return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const body = await readJsonBody(request)
			const project = body.project !== null && typeof body.project === 'object' ? body.project : {}
			const items = (Array.isArray(body.items) ? body.items : []).map((item) => ({
				title: item?.title,
				priority: item?.priority,
				due: item?.due ?? dueAfterDays(item?.typicalDays, deps.now),
				assignee: item?.assignee,
				watch: item?.watch,
			}))
			const result = await deps.store.bootstrapProject({
				project: {
					...project,
					template_source: project.templateSource ?? project.template_source,
				},
				items,
				sourceRef: 'bootstrap',
			})
			return json(response, 200, { ok: true, project: result.project, tasks: result.tasks })
		}

		// --- project row order ----------------------------------------------
		if (route === '/projects/reorder') {
			if (method !== 'POST') return json(response, 405, { ok: false, error: 'method-not-allowed' })
			const body = await readJsonBody(request)
			const result = await deps.store.reorderProjects(body.ids ?? [])
			return json(response, 200, { ok: true, projects: result.projects })
		}

		return json(response, 404, { ok: false, error: `unknown-route: ${route}` })
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		logger?.warn?.(`task-hub: ${request.method ?? 'GET'} ${request.url ?? ''} 失败：${message}`)
		return json(response, 200, { ok: false, error: message, code: error?.code ?? 'failed' })
	}
}

/**
 * Register the REST routes on the Host web server.
 * @param {object} ctx - plugin context carrying `webServer`.
 * @param {object} deps - collaborators for {@link handleApiRequest}.
 * @returns {() => void} the disposer removing the route.
 */
export function registerApi(ctx, deps) {
	try {
		return ctx.webServer.register({
			kind: 'prefix',
			path: API_BASE,
			handler: (request, response) => handleApiRequest(deps, request, response),
		})
	} catch (error) {
		// The Host web server keeps prefix routes until the process restarts: a
		// hot re-activation of this row collides with the route the previous
		// fiber registered. Failing here would also take the tools, commands and
		// patrol down with it, so log loudly and continue — the stale handler
		// still reads the same tasks.json, and a full DSH restart clears it.
		const message = error instanceof Error ? error.message : String(error)
		if (/duplicate/i.test(message)) {
			deps.logger?.warn?.(`task-hub: REST 路由已存在（热重载残留），本次沿用旧 handler；完全重启 DSH 可清理：${message}`)
			deps.logger?.warn?.(`task-hub: needsRestart:true — 旧 fiber 仍持有 ${API_BASE}（${message}）；读路由每次会 refreshFromDiskIfChanged，写入仍走文件，数据不会丢`)
			return () => {}
		}
		throw error
	}
}
