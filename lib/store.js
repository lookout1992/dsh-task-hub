/**
 * TaskStore — the single writer of `tasks.json`.
 *
 * Owner rules (DESIGN.md §3.1, IMPL-CONTRACT.md §2):
 * - atomic write: write `tasks.json.tmp` → `copyFile` over the target → unlink
 *   the tmp file (Windows `rename` over an existing file is not atomic enough);
 * - one snapshot per day: `backups/YYYY-MM-DD@<machine>/tasks.json`, pruned
 *   after `backupKeepDays` days, so two machines never overwrite each other;
 * - before every write the target's mtime is compared with the mtime this
 *   store loaded; an external change (the other machine, or Obsidian-side
 *   tooling) reloads first and reports `conflict: true` to the caller;
 * - reads always return deep copies, so no caller can mutate the live state;
 * - a corrupt target is preserved as `tasks.json.corrupt-<stamp>` and the
 *   newest snapshot is restored in place (DESIGN §8.1 crash safety).
 */

import { copyFile, mkdir, readFile, readdir, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir, hostname } from 'node:os'
import path from 'node:path'

import { parseEveryRule, nextOccurrence, formatRule } from './recurrence.js'
import { parseTimeText, toLocalIso } from './timeparse.js'

/** Schema version written into `meta.schema`. */
export const SCHEMA_VERSION = 1

/** The six task statuses, in board order. */
export const TASK_STATUSES = Object.freeze(['todo', 'doing', 'waiting', 'blocked', 'unverified', 'done'])

/** The three priorities, highest first. */
export const PRIORITIES = Object.freeze(['P0', 'P1', 'P2'])

/** Image extensions accepted by `addAttachment` (the whitelist). */
export const ATTACHMENT_EXTS = Object.freeze(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'])

/** Maximum decoded size of one uploaded attachment (bytes). */
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024

/** A markdown image link line pointing into the attachments tree, e.g. `![shot.png](attachments/t1/ab12..png)`. */
const ATTACHMENT_LINK_RE = /^!\[[^\]]*\]\((attachments\/[^)\s]+)\)\s*$/

/**
 * Build the markdown link line for one attachment (the detail text is the
 * source of truth for where the image shows up in the read-only view).
 * @param {string} name - original file name (alt text).
 * @param {string} file - attachment file reference.
 * @returns {string} the `![name](file)` line.
 */
export function attachmentLinkLine(name, file) {
	return `![${name}](${file})`
}

/**
 * Drop the markdown link lines that point at one attachment file. Only lines
 * whose URL is exactly that file are removed, so user-written text (including
 * other links) is never touched.
 * @param {unknown} detail - task detail text.
 * @param {string} file - attachment file reference.
 * @returns {string} the text without that link line.
 */
export function removeAttachmentLinkLines(detail, file) {
	if (typeof detail !== 'string' || detail.length === 0) return typeof detail === 'string' ? detail : ''
	const kept = []
	for (const line of detail.split('\n')) {
		const match = ATTACHMENT_LINK_RE.exec(line)
		if (match !== null && match[1] === file) continue
		kept.push(line)
	}
	return kept.join('\n')
}

/**
 * Lowercase extension of a file name, or '' when the name has none.
 * @param {unknown} name - candidate file name.
 * @returns {string} the extension without the dot.
 */
export function attachmentExtOf(name) {
	if (typeof name !== 'string') return ''
	const match = /\.([a-z0-9]+)$/i.exec(name)
	return match === null ? '' : match[1].toLowerCase()
}

/**
 * Detect the image type from magic bytes (png/jpg/gif/webp/bmp).
 * @param {unknown} buffer - decoded bytes.
 * @returns {'png'|'jpg'|'gif'|'webp'|'bmp'|null} the type, or null when unrecognized.
 */
export function detectImageType(buffer) {
	if (!Buffer.isBuffer(buffer)) return null
	const latin = (start, end) => buffer.subarray(start, end).toString('latin1')
	if (buffer.length >= 8 && latin(0, 8) === '\x89PNG\r\n\x1a\n') return 'png'
	if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg'
	if (buffer.length >= 6 && (latin(0, 6) === 'GIF87a' || latin(0, 6) === 'GIF89a')) return 'gif'
	if (buffer.length >= 12 && latin(0, 4) === 'RIFF' && latin(8, 12) === 'WEBP') return 'webp'
	if (buffer.length >= 2 && buffer[0] === 0x42 && buffer[1] === 0x4d) return 'bmp'
	return null
}

/**
 * Decode a base64 attachment body strictly: whitespace is tolerated, anything
 * that does not round-trip back to the same base64 text is rejected.
 * @param {unknown} data - base64 text.
 * @returns {Buffer} the decoded bytes (non-empty).
 */
export function decodeAttachmentData(data) {
	if (typeof data !== 'string') throw fail('invalid-attachment', 'task-hub: 附件 data 必须是 base64 字符串')
	const compact = data.replace(/\s+/g, '')
	if (compact.length === 0) throw fail('invalid-attachment', 'task-hub: 附件内容为空')
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) throw fail('invalid-attachment', 'task-hub: 附件 data 不是合法 base64')
	const buffer = Buffer.from(compact, 'base64')
	if (buffer.length === 0) throw fail('invalid-attachment', 'task-hub: 附件内容为空')
	const unpadded = (value) => value.replace(/=+$/, '')
	if (unpadded(buffer.toString('base64')) !== unpadded(compact)) {
		throw fail('invalid-attachment', 'task-hub: 附件 data 不是合法 base64')
	}
	return buffer
}

/** Default data directory (per-user, outside any cloud-synced folder). */
export const DEFAULT_DATA_DIR = path.join(homedir(), '.dsh-task-hub')

/** Project kinds. */
export const PROJECT_KINDS = Object.freeze(['company-project', 'company-misc', 'personal'])

/** Title fragments that mean "cross-project" instead of one project. */
const CROSS_PROJECT = /(^|\s)(all\s*项目|所有项目|跨项目|通用)/i

/** Seed projects created on a fresh data directory: none — start empty. */
const PROJECT_SEEDS = Object.freeze([])

/** Colors handed out to new projects, in order. */
const PROJECT_COLORS = Object.freeze(['#4f7cff', '#c8a24a', '#3fa76b', '#c05b5b', '#8a63d2', '#2f9db5', '#a06a3c', '#6b7280'])

/** Statuses that mean "not finished yet". */
const OPEN_STATUSES = Object.freeze(['todo', 'doing', 'waiting', 'blocked'])

/**
 * Short machine identity used in snapshot directory names.
 * @param {string} [host] - hostname, defaults to `os.hostname()`.
 * @returns {string} first 8 hex characters of the hostname hash.
 */
export function machineId(host = hostname()) {
	return createHash('sha256').update(String(host)).digest('hex').slice(0, 8)
}

/** @param {unknown} value - any value. @returns {boolean} whether it is a plain object. */
function isRecord(value) {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * JSON deep copy; the whole model is plain JSON data.
 * @param {unknown} value - any JSON value.
 * @returns {unknown} an independent copy.
 */
function deepCopy(value) {
	return value === undefined ? undefined : structuredClone(value)
}

/** Local `YYYY-MM-DD`. @param {Date} date - the instant. @returns {string} */
function dateStamp(date) {
	const pad = (value) => String(value).padStart(2, '0')
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** File-system-safe timestamp. @param {Date} date - the instant. @returns {string} */
function fileStamp(date) {
	return `${dateStamp(date)}T${String(date.getHours()).padStart(2, '0')}${String(date.getMinutes()).padStart(2, '0')}${String(date.getSeconds()).padStart(2, '0')}`
}

/**
 * Build a coded error so the REST layer can map it to a stable reason.
 * @param {string} code - stable machine-readable code.
 * @param {string} message - human-readable message.
 * @returns {Error} the error, carrying `code`.
 */
function fail(code, message) {
	const error = new Error(message)
	error.code = code
	return error
}

/** A trimmed non-empty string or a coded failure. @param {unknown} value - candidate. @param {string} field - field name for the message. @returns {string} */
function requireText(value, field) {
	if (typeof value !== 'string' || value.trim().length === 0) {
		throw fail('invalid-input', `task-hub: ${field} 不能为空`)
	}
	return value.trim()
}

/** Maximum stored length of an assignee display name. */
export const MAX_ASSIGNEE_LENGTH = 120

/**
 * The neutral self marker: a task whose assignee contains it is "mine".
 *
 * `watch` is derived from this: a task assigned to someone else is something I
 * follow rather than do. Users override it via the `me` row-config key.
 */
export const MYSELF = 'me'

/**
 * Whether an assignee is me.
 * @param {string|null} assignee - display name.
 * @returns {boolean} whether it is my own work.
 */
export function isMine(assignee) {
	return typeof assignee === 'string' && assignee.toLowerCase().includes(MYSELF.toLowerCase())
}

/**
 * Normalize an assignee value: trimmed, collapsed, length-capped; empty → null.
 * @param {unknown} value - candidate.
 * @returns {string|null} the assignee, or null for "me" / unassigned.
 */
export function normalizeAssignee(value) {
	if (value === null || value === undefined) return null
	const text = String(value).replace(/\s+/g, ' ').trim()
	return text.length === 0 ? null : text.slice(0, MAX_ASSIGNEE_LENGTH)
}

/**
 * Keep a new task's `status` and `waiting_on` consistent.
 *
 * `waiting_on` only makes sense for `waiting`. So when the caller passes a
 * waiting target without a status, the card IS a waiting card; when the caller
 * passes an explicit non-waiting status together with `waiting_on`, the orphan
 * reason is dropped instead of being stored on a `todo`/`doing` card.
 *
 * @param {unknown} status - the requested status (undefined = not given).
 * @param {unknown} waitingOn - the requested waiting reason.
 * @returns {{status: string|undefined, waiting_on: string|null|undefined}} the resolved pair.
 */
export function resolveAddStatus(status, waitingOn) {
	const explicit = typeof status === 'string' && status.trim().length > 0 ? status.trim() : null
	const waiting = typeof waitingOn === 'string' && waitingOn.trim().length > 0 ? waitingOn.trim() : null
	if (explicit === null) {
		return waiting === null ? { status: undefined, waiting_on: undefined } : { status: 'waiting', waiting_on: waiting }
	}
	if (explicit !== 'waiting' && waiting !== null) return { status: explicit, waiting_on: null }
	return { status: explicit, waiting_on: waiting ?? undefined }
}

/**
 * An empty task with every documented field present.
 * @param {object} [overrides] - field values to apply.
 * @returns {object} the task.
 */
export function emptyTask(overrides = {}) {
	const now = overrides.created_at ?? toLocalIso(new Date())
	return {
		id: '',
		title: '',
		detail: '',
		projects: [],
		status: 'todo',
		priority: 'P1',
		due: null,
		remind_at: null,
		remind_state: 'none',
		every: null,
		every_parsed: null,
		depends: [],
		waiting_on: null,
		// Team awareness: who does it (null = me) and whether I only follow it.
		assignee: null,
		watch: false,
		source: { type: 'chat', ref: '' },
		acceptance: { criteria: '', evidence: '' },
		tags: [],
		time_spent_min: 0,
		created_at: now,
		updated_at: now,
		done_at: null,
		session_id: null,
		parent: null,
		external_key: null,
		notes: [],
		// Image attachments: files live under attachments/<id>/, only the
		// reference array is stored here (DESIGN: never base64 into tasks.json).
		attachments: [],
		lesson: '',
		// Patrol bookkeeping (not shown in the UI, see docs/DETAIL.md).
		escalate_count: 0,
		last_alert_at: null,
		spawned_id: null,
		...overrides,
	}
}

/**
 * Fill documented defaults into one stored task without dropping unknown keys.
 * @param {object} raw - task read from disk.
 * @returns {object} the normalized task.
 */
function normalizeTask(raw) {
	const task = { ...emptyTask(), ...raw }
	if (!Array.isArray(task.projects)) task.projects = []
	if (!Array.isArray(task.depends)) task.depends = []
	if (!Array.isArray(task.tags)) task.tags = []
	if (!Array.isArray(task.notes)) task.notes = []
	// Attachments: non-array → empty; each entry must carry id/name/file, the
	// rest gets default-filled (a hand-edited file must never break the load).
	if (!Array.isArray(task.attachments)) task.attachments = []
	else {
		task.attachments = task.attachments.filter(isRecord).map((att) => ({
			id: typeof att.id === 'string' && att.id.length > 0 ? att.id : '',
			name: typeof att.name === 'string' ? att.name : '',
			file: typeof att.file === 'string' ? att.file : '',
			size: typeof att.size === 'number' && Number.isFinite(att.size) ? att.size : 0,
			added_at: typeof att.added_at === 'string' ? att.added_at : '',
		})).filter((att) => att.id !== '' && att.name !== '' && att.file !== '')
	}
	if (!isRecord(task.source)) task.source = { type: 'chat', ref: '' }
	if (!isRecord(task.acceptance)) task.acceptance = { criteria: '', evidence: '' }
	if (typeof task.acceptance.evidence !== 'string') task.acceptance.evidence = ''
	if (typeof task.acceptance.criteria !== 'string') task.acceptance.criteria = ''
	if (!TASK_STATUSES.includes(task.status)) task.status = 'todo'
	if (!PRIORITIES.includes(task.priority)) task.priority = 'P1'
	if (typeof task.escalate_count !== 'number' || !Number.isFinite(task.escalate_count)) task.escalate_count = 0
	task.assignee = normalizeAssignee(task.assignee)
	task.watch = task.watch === true
	return task
}

/**
 * Fill defaults into one stored project without dropping unknown keys.
 * @param {object} raw - project read from disk.
 * @param {number} index - 0-based position, used for the fallback id and order.
 * @returns {object} the normalized project.
 */
function normalizeProject(raw, index) {
	return {
		id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : `p${index + 1}`,
		name: typeof raw.name === 'string' ? raw.name : `项目${index + 1}`,
		kind: PROJECT_KINDS.includes(raw.kind) ? raw.kind : 'company-misc',
		status: raw.status === 'archived' ? 'archived' : 'active',
		deadline: typeof raw.deadline === 'string' ? raw.deadline : null,
		// Project kickoff date (when the project actually started).
		started_at: typeof raw.started_at === 'string' ? raw.started_at : null,
		color: typeof raw.color === 'string' ? raw.color : PROJECT_COLORS[index % PROJECT_COLORS.length],
		created_at: typeof raw.created_at === 'string' ? raw.created_at : toLocalIso(new Date()),
		notes: typeof raw.notes === 'string' ? raw.notes : '',
		iteration: raw.iteration ?? null,
		template_source: raw.template_source ?? null,
		// Board row order; files written before this field existed fall back to
		// their array position, which preserves the order the panel already showed.
		order: typeof raw.order === 'number' && Number.isInteger(raw.order) ? raw.order : index,
		// Weekly-report activity weeks (machine-derived by /projects/activity);
		// the timeline renders them as contiguous runs with real idle gaps.
		active_weeks: Array.isArray(raw.active_weeks)
			? raw.active_weeks.filter((week) => typeof week === 'string' && week.length > 0)
			: null,
	}
}

/**
 * Fresh state for a new data directory: no seed projects, no tasks.
 * @param {() => Date} now - clock.
 * @returns {{meta: object, projects: object[], tasks: object[]}} the state.
 */
export function seedState(now = () => new Date()) {
	const stamp = toLocalIso(now())
	return {
		meta: { schema: SCHEMA_VERSION, seq: 0, updated_at: stamp, updated_by: machineId() },
		projects: PROJECT_SEEDS.map((seed, index) => normalizeProject({ ...seed, created_at: stamp }, index)),
		tasks: [],
	}
}

/**
 * Validate the top-level shape read from disk.
 * @param {unknown} parsed - JSON.parse result.
 * @returns {{meta: object, projects: object[], tasks: object[]}} the normalized state.
 */
function normalizeState(parsed) {
	if (!isRecord(parsed)) throw new TypeError('tasks.json 根节点不是对象')
	if (!Array.isArray(parsed.tasks)) throw new TypeError('tasks.json 缺少 tasks 数组')
	if (!Array.isArray(parsed.projects)) throw new TypeError('tasks.json 缺少 projects 数组')
	const meta = isRecord(parsed.meta) ? parsed.meta : {}
	const extras = { ...meta }
	delete extras.schema
	delete extras.seq
	delete extras.updated_at
	delete extras.updated_by
	const state = {
		meta: {
			schema: typeof meta.schema === 'number' ? meta.schema : SCHEMA_VERSION,
			seq: typeof meta.seq === 'number' && Number.isInteger(meta.seq) ? meta.seq : 0,
			updated_at: typeof meta.updated_at === 'string' ? meta.updated_at : null,
			updated_by: typeof meta.updated_by === 'string' ? meta.updated_by : null,
			...extras,
		},
		projects: parsed.projects.map((project, index) => normalizeProject(isRecord(project) ? project : {}, index)),
		tasks: parsed.tasks.filter(isRecord).map(normalizeTask),
	}
	// Keep `seq` consistent with the ids actually present, so a hand-edited file
	// can never hand out a duplicate id.
	const highest = state.tasks.reduce((max, task) => {
		const match = /^t(\d+)$/.exec(task.id)
		return match === null ? max : Math.max(max, Number(match[1]))
	}, 0)
	state.meta.seq = Math.max(state.meta.seq, highest)
	state.meta.schema = SCHEMA_VERSION
	return state
}

/**
 * Deterministic task ordering: priority, then due (earliest first, no due
 * last), then creation time.
 * @param {object} a - task.
 * @param {object} b - task.
 * @returns {number} comparison result.
 */
export function compareTasks(a, b) {
	const rank = { P0: 0, P1: 1, P2: 2 }
	const byPriority = (rank[a.priority] ?? 1) - (rank[b.priority] ?? 1)
	if (byPriority !== 0) return byPriority
	const aDue = a.due === null || a.due === undefined ? Number.POSITIVE_INFINITY : Date.parse(a.due)
	const bDue = b.due === null || b.due === undefined ? Number.POSITIVE_INFINITY : Date.parse(b.due)
	if (aDue !== bDue) {
		if (Number.isNaN(aDue)) return 1
		if (Number.isNaN(bDue)) return -1
		return aDue - bDue
	}
	return String(a.created_at ?? '').localeCompare(String(b.created_at ?? ''))
}

/** Whether a task counts as open. @param {object} task - task. @returns {boolean} */
export function isOpenTask(task) {
	return OPEN_STATUSES.includes(task.status)
}

/**
 * Deterministic project row ordering: explicit `order`, then id as the tie-break.
 * @param {object} a - project.
 * @param {object} b - project.
 * @returns {number} comparison result.
 */
export function compareProjects(a, b) {
	const aOrder = typeof a?.order === 'number' && Number.isFinite(a.order) ? a.order : 0
	const bOrder = typeof b?.order === 'number' && Number.isFinite(b.order) ? b.order : 0
	if (aOrder !== bOrder) return aOrder - bOrder
	return String(a?.id ?? '').localeCompare(String(b?.id ?? ''))
}

/**
 * A project list in board row order.
 * @param {object[]} projects - projects.
 * @returns {object[]} a sorted copy.
 */
export function sortProjects(projects) {
	return [...projects].sort(compareProjects)
}

/**
 * Resolve one project reference (id, full name, or trailing name segment)
 * against a project list.
 * @param {object[]} projects - the project list.
 * @param {string} reference - the reference.
 * @returns {string} the project id.
 */
export function resolveProjectId(projects, reference) {
	if (typeof reference !== 'string' || reference.trim().length === 0) {
		throw fail('invalid-project', 'task-hub: 项目引用为空')
	}
	const wanted = reference.trim()
	const byId = projects.find((project) => project.id === wanted)
	if (byId !== undefined) return byId.id
	const lower = wanted.toLowerCase()
	const byName = projects.find((project) => project.name.toLowerCase() === lower)
	if (byName !== undefined) return byName.id
	const bySegment = projects.find((project) => project.name.toLowerCase().endsWith(`/${lower}`))
	if (bySegment !== undefined) return bySegment.id
	if (CROSS_PROJECT.test(wanted)) {
		const misc = projects.find((project) => project.kind === 'company-misc')
		if (misc !== undefined) return misc.id
	}
	throw fail('invalid-project', `task-hub: 未知项目「${wanted}」；可用：${projects.map((project) => project.name).join('、')}`)
}

/**
 * Infer project ids and cross-project tags from a title.
 * @param {object[]} projects - the project list.
 * @param {string} title - the task title.
 * @returns {{projects: string[], tags: string[]}} the inference.
 */
export function inferProjectRefs(projects, title) {
	const misc = projects.find((project) => project.kind === 'company-misc')
	const fallback = misc ?? projects[0]
	if (fallback === undefined) throw fail('invalid-project', 'task-hub: 数据文件没有任何项目，无法归属任务')
	return { projects: [fallback.id], tags: CROSS_PROJECT.test(String(title)) ? ['跨项目'] : [] }
}

/** Whether an ISO timestamp falls on the local day of `now`. @param {string} iso - timestamp. @param {Date} now - reference. @returns {boolean} */
export function isSameLocalDay(iso, now) {
	if (typeof iso !== 'string') return false
	const date = new Date(iso)
	if (Number.isNaN(date.getTime())) return false
	return dateStamp(date) === dateStamp(now)
}

/** Whether a task's dependency list is fully satisfied. @param {object} task - task. @param {Map<string, object>} byId - all tasks. @returns {boolean} */
function depsResolved(task, byId) {
	if (!Array.isArray(task.depends) || task.depends.length === 0) return true
	return task.depends.every((id) => byId.get(id)?.status === 'done')
}

/**
 * The task store. Construct, `await init()`, then use the CRUD helpers.
 */
export class TaskStore {
	#dataDir
	#filePath
	#backupKeepDays
	#remindLeadMin
	#logger
	#machineId
	#now
	#onCompleted
	#state = null
	#mtimeMs = null
	#fileSize = null
	#recovery = null
	#inited = false
	#queue = Promise.resolve()

	/**
	 * @param {object} options - store options.
	 * @param {string} [options.dataDir] - directory holding `tasks.json`.
	 * @param {number} [options.backupKeepDays] - daily snapshots to keep.
	 * @param {number} [options.remindLeadMin] - default reminder lead time.
	 * @param {{info?: Function, warn?: Function, error?: Function}} [options.logger] - logger.
	 * @param {string} [options.machineId] - override the machine identity (tests).
	 * @param {() => Date} [options.now] - injectable clock.
	 * @param {(task: object) => Promise<void>|void} [options.onCompleted] - called after a task
	 *   reaches `done` (never for `unverified`), after the data file is written. Its failure
	 *   is logged and swallowed: a markdown mirror must never fail `task_done`.
	 */
	constructor(options = {}) {
		this.#dataDir = options.dataDir ?? DEFAULT_DATA_DIR
		this.#filePath = path.join(this.#dataDir, 'tasks.json')
		this.#backupKeepDays = options.backupKeepDays ?? 30
		this.#remindLeadMin = options.remindLeadMin ?? 60
		this.#logger = options.logger ?? console
		this.#machineId = options.machineId ?? machineId()
		this.#now = options.now ?? (() => new Date())
		this.#onCompleted = options.onCompleted ?? null
	}

	/** @returns {string} the data directory. */
	get dataDir() {
		return this.#dataDir
	}

	/** @returns {string} the absolute `tasks.json` path. */
	get filePath() {
		return this.#filePath
	}

	/** @returns {string} the machine identity used in snapshot directory names. */
	get machineId() {
		return this.#machineId
	}

	/** @returns {object|null} the last corruption recovery, if any. */
	get recovery() {
		return this.#recovery === null ? null : deepCopy(this.#recovery)
	}

	/** @returns {number|null} mtime (ms) of the target as this store knows it. */
	get loadedMtimeMs() {
		return this.#mtimeMs
	}

	/** @returns {string} the backups directory. */
	get backupDir() {
		return path.join(this.#dataDir, 'backups')
	}

	/**
	 * Create the directory, clean crash residue, load or seed the data file, and
	 * prune expired snapshots.
	 * @returns {Promise<object>} a deep copy of the loaded state.
	 */
	async init() {
		await mkdir(this.#dataDir, { recursive: true })
		await this.#cleanupStaleTmp()
		await this.#load()
		await this.#pruneBackups()
		this.#inited = true
		return this.read()
	}

	/**
	 * The whole state as a deep copy.
	 * @returns {{meta: object, projects: object[], tasks: object[]}} the state.
	 */
	read() {
		if (this.#state === null) throw fail('not-initialized', 'task-hub: store.init() 尚未完成')
		return deepCopy(this.#state)
	}

	/**
	 * One task as a deep copy.
	 * @param {string} id - task id.
	 * @returns {object|undefined} the task.
	 */
	getTask(id) {
		const task = this.read().tasks.find((entry) => entry.id === id)
		return task
	}

	/**
	 * Filtered, sorted tasks as deep copies.
	 * @param {object} [filter] - filter options.
	 * @param {string|string[]} [filter.status] - one status or an array.
	 * @param {string} [filter.project] - project id, full name, or name token.
	 * @param {'today'|'overdue'|'week'|'nodue'} [filter.due] - due bucket.
	 * @param {'chat'|'note'|'web'} [filter.source] - source type.
	 * @param {number} [filter.limit] - result cap.
	 * @param {boolean} [filter.includeDone] - keep finished tasks (default true).
	 * @returns {object[]} the tasks.
	 */
	list(filter = {}) {
		const state = this.read()
		const now = this.#now()
		let tasks = state.tasks
		if (filter.status !== undefined) {
			const wanted = Array.isArray(filter.status) ? filter.status : [filter.status]
			tasks = tasks.filter((task) => wanted.includes(task.status))
		}
		if (filter.project !== undefined) {
			const projectId = this.#resolveProjectId(state, filter.project)
			tasks = tasks.filter((task) => task.projects.includes(projectId))
		}
		if (filter.source !== undefined) {
			tasks = tasks.filter((task) => task.source?.type === filter.source)
		}
		if (filter.due !== undefined) {
			tasks = tasks.filter((task) => {
				if (task.due === null || task.due === undefined) return filter.due === 'nodue'
				const due = new Date(task.due).getTime()
				if (Number.isNaN(due)) return false
				if (filter.due === 'today') return isSameLocalDay(task.due, now)
				if (filter.due === 'overdue') return due < now.getTime() && isOpenTask(task)
				if (filter.due === 'week') {
					const horizon = now.getTime() + 7 * 86_400_000
					return due >= now.getTime() && due <= horizon
				}
				if (filter.due === 'nodue') return false
				return true
			})
		}
		if (filter.includeDone === false) tasks = tasks.filter(isOpenTask)
		const sorted = [...tasks].sort(compareTasks)
		return typeof filter.limit === 'number' && filter.limit > 0 ? sorted.slice(0, filter.limit) : sorted
	}

	/**
	 * Counts for the panel badge and the `/state.today` block.
	 * @returns {{due: number, overdue: number, doing: number, waiting: number, unverified: number, open: number, total: number}} the counts.
	 */
	todaySummary() {
		const state = this.read()
		const now = this.#now()
		const open = state.tasks.filter(isOpenTask)
		const overdue = open.filter((task) => typeof task.due === 'string' && Date.parse(task.due) < now.getTime())
		const due = open.filter((task) => isSameLocalDay(task.due, now))
		return {
			due: due.length,
			overdue: overdue.length,
			doing: state.tasks.filter((task) => task.status === 'doing').length,
			waiting: state.tasks.filter((task) => task.status === 'waiting').length,
			unverified: state.tasks.filter((task) => task.status === 'unverified').length,
			open: open.length,
			total: state.tasks.length,
		}
	}

	/**
	 * Reload when another writer touched the file.
	 * @returns {Promise<{reloaded: boolean, conflict: boolean}>} whether the store reloaded.
	 */
	async refresh() {
		if (this.#state === null) return { reloaded: false, conflict: false }
		const mtime = await this.#targetMtime()
		const changed = mtime === null ? this.#mtimeMs !== null : mtime !== this.#mtimeMs
		if (!changed) return { reloaded: false, conflict: false }
		this.#logger?.warn?.(`task-hub: tasks.json 被外部修改（mtime ${this.#mtimeMs} → ${mtime}），已重新加载`)
		await this.#load()
		return { reloaded: true, conflict: true }
	}

	/**
	 * Re-read the data file when its mtime/size differs from the in-memory load.
	 *
	 * This is what the read routes call before answering: a second store instance
	 * (or a hot-reloaded plugin left behind by an old fiber) must never serve a
	 * snapshot that no longer matches the file. The reload goes through the same
	 * `#load()`/`normalizeState` path as `init()`, so a stale store converges on
	 * exactly the state a fresh process would read.
	 *
	 * @returns {Promise<{reloaded: boolean}>} whether the memory state was replaced.
	 */
	async refreshFromDiskIfChanged() {
		if (this.#state === null) return { reloaded: false }
		const stamp = await this.#targetStat()
		if (stamp === null) return { reloaded: false }
		const unchanged = this.#mtimeMs !== null && this.#fileSize !== null
			&& stamp.mtimeMs === this.#mtimeMs && stamp.size === this.#fileSize
		if (unchanged) return { reloaded: false }
		this.#logger?.warn?.(`task-hub: tasks.json 已被外部写入（mtime ${this.#mtimeMs} → ${stamp.mtimeMs}，size ${this.#fileSize} → ${stamp.size}），读路由已重新加载`)
		await this.#load()
		return { reloaded: true }
	}

	/**
	 * Projects plus their open-task counts, in board row order.
	 * @returns {object[]} project rows.
	 */
	projectsList() {
		const state = this.read()
		return sortProjects(state.projects).map((project) => ({
			...project,
			open: state.tasks.filter((task) => isOpenTask(task) && task.projects.includes(project.id)).length,
			total: state.tasks.filter((task) => task.projects.includes(project.id)).length,
		}))
	}

	/**
	 * Raw projects in board row order (the shape `/state` returns).
	 * @returns {object[]} sorted copies.
	 */
	projectsOrdered() {
		return sortProjects(this.read().projects)
	}

	/**
	 * Create a task.
	 * @param {object} input - task fields (see IMPL-CONTRACT §4).
	 * @returns {Promise<object>} the created task.
	 */
	async addTask(input) {
		return this.#mutate(async (draft) => {
			const task = this.#buildTask(draft, input)
			draft.tasks.push(task)
			return { task: deepCopy(task), conflict: false }
		})
	}

	/**
	 * Patch one task.
	 * @param {string} id - task id.
	 * @param {object} patch - fields to change.
	 * @returns {Promise<object>} the patched task.
	 */
	async updateTask(id, patch) {
		if (!isRecord(patch)) throw fail('invalid-input', 'task-hub: patch 必须是对象')
		const result = await this.#mutate(async (draft) => {
			const task = draft.tasks.find((entry) => entry.id === id)
			if (task === undefined) throw fail('not-found', `task-hub: 找不到任务 ${id}`)
			const cascaded = this.#applyPatch(draft, task, patch)
			return { task: deepCopy(task), cascaded, conflict: false }
		})
		// A status patch that finishes the task is a completion path like any
		// other: the writeback hook fires for it and its cascaded children
		// (the drawer's status dropdown used to skip the markdown mirror).
		if ((patch.status === 'done' || patch.status === 'unverified') && this.#onCompleted !== null) {
			await this.#fireCompleted([result.task, ...(Array.isArray(result.cascaded) ? result.cascaded : [])])
		}
		return result
	}

	/**
	 * Attach one image to a task.
	 *
	 * The bytes land in `attachments/<taskId>/<sha1>.<ext>` and only a reference
	 * is written into tasks.json. The file is written FIRST: a failed file write
	 * must never leave a dangling reference behind. The reference id is
	 * `a` + the first 8 hex chars of the content sha1, so re-uploading the same
	 * bytes is idempotent — the file is reused and the reference is not
	 * duplicated.
	 *
	 * @param {string} id - task id.
	 * @param {{name?: string, data?: string, linkIntoDetail?: boolean}} input - original file
	 *   name, base64 body, and whether the markdown link line is appended to
	 *   `detail` (default true: one transaction keeps the link and the file
	 *   reference from drifting apart).
	 * @returns {Promise<{attachment: object, task: object, deduped: boolean, conflict: boolean}>} the attachment and task.
	 */
	async addAttachment(id, input = {}) {
		if (typeof id !== 'string' || id.length === 0) throw fail('invalid-input', 'task-hub: 缺少任务 id')
		const name = requireText(input?.name, 'name')
		const buffer = decodeAttachmentData(input?.data)
		if (buffer.length > ATTACHMENT_MAX_BYTES) {
			throw fail('attachment-too-large', `task-hub: 附件超过 ${ATTACHMENT_MAX_BYTES} 字节上限`)
		}
		// Magic bytes decide the type; a text file renamed to .png stops here.
		const detected = detectImageType(buffer)
		if (detected === null) {
			throw fail('invalid-attachment', 'task-hub: 无法识别图片类型（仅支持 png/jpg/jpeg/gif/webp/bmp）')
		}
		const claimed = attachmentExtOf(name)
		if (claimed !== '') {
			if (!ATTACHMENT_EXTS.includes(claimed)) {
				throw fail('invalid-attachment', `task-hub: 不支持的附件扩展名「${claimed}」`)
			}
			if (claimed !== detected && !(claimed === 'jpeg' && detected === 'jpg')) {
				throw fail('invalid-attachment', `task-hub: 文件内容是 ${detected}，与扩展名 ${claimed} 不符`)
			}
		}
		// The task must exist before any byte is written.
		if (this.getTask(id) === undefined) throw fail('not-found', `task-hub: 找不到任务 ${id}`)
		const sha1 = createHash('sha1').update(buffer).digest('hex')
		// The stored reference always uses forward slashes (the file syncs
		// between machines); IO converts to the native separator.
		const relFile = `attachments/${id}/${sha1}.${detected}`
		const absPath = path.join(this.#dataDir, ...relFile.split('/'))
		const exists = await stat(absPath).then(() => true, () => false)
		if (!exists) {
			await mkdir(path.dirname(absPath), { recursive: true })
			await writeFile(absPath, buffer)
		}
		return this.#mutate(async (draft) => {
			const task = draft.tasks.find((entry) => entry.id === id)
			if (task === undefined) throw fail('not-found', `task-hub: 找不到任务 ${id}`)
			if (!Array.isArray(task.attachments)) task.attachments = []
			const existing = task.attachments.find((att) => isRecord(att) && att.file === relFile)
			if (existing !== undefined) {
				return { attachment: deepCopy(existing), task: deepCopy(task), deduped: true }
			}
			const attachment = {
				id: `a${sha1.slice(0, 8)}`,
				name,
				file: relFile,
				size: buffer.length,
				added_at: toLocalIso(this.#now()),
			}
			task.attachments.push(attachment)
			task.updated_at = toLocalIso(this.#now())
			// Same transaction: append the markdown link line to `detail` so the
			// read-only description view renders the image inline. A re-upload
			// that dedups never appends a second line.
			if (input?.linkIntoDetail !== false) {
				if (typeof task.detail !== 'string') task.detail = ''
				const link = attachmentLinkLine(name, relFile)
				task.detail = task.detail.length === 0
					? link
					: `${task.detail}${task.detail.endsWith('\n') ? '' : '\n'}${link}`
			}
			return { attachment: deepCopy(attachment), task: deepCopy(task), deduped: false }
		})
	}

	/**
	 * Remove one attachment reference; the file itself is deleted only when no
	 * task still references it (a hand-edited file can share one path between
	 * tasks).
	 * @param {string} id - task id.
	 * @param {string} attachmentId - attachment id.
	 * @returns {Promise<{removed: object, task: object}>} the removed attachment and the task.
	 */
	async removeAttachment(id, attachmentId) {
		if (typeof id !== 'string' || id.length === 0) throw fail('invalid-input', 'task-hub: 缺少任务 id')
		if (typeof attachmentId !== 'string' || attachmentId.length === 0) throw fail('invalid-input', 'task-hub: 缺少附件 id')
		const outcome = await this.#mutate(async (draft) => {
			const task = draft.tasks.find((entry) => entry.id === id)
			if (task === undefined) throw fail('not-found', `task-hub: 找不到任务 ${id}`)
			const list = Array.isArray(task.attachments) ? task.attachments : []
			const index = list.findIndex((att) => isRecord(att) && att.id === attachmentId)
			if (index < 0) throw fail('not-found', `task-hub: 找不到附件 ${attachmentId}`)
			const [removed] = list.splice(index, 1)
			task.attachments = list
			task.updated_at = toLocalIso(this.#now())
			// The markdown link line for this file leaves `detail` with the
			// reference; other lines (user text, other links) stay untouched.
			if (typeof task.detail === 'string' && task.detail.length > 0) {
				task.detail = removeAttachmentLinkLines(task.detail, removed.file)
			}
			const stillUsed = draft.tasks.some((entry) => (Array.isArray(entry.attachments) ? entry.attachments : [])
				.some((att) => isRecord(att) && att.file === removed.file))
			return { removed: deepCopy(removed), task: deepCopy(task), stillUsed }
		})
		// File cleanup happens after the reference is gone; a failed unlink is
		// only an orphan file, never a broken reference, so it is just logged.
		if (!outcome.stillUsed && typeof outcome.removed.file === 'string' && outcome.removed.file.length > 0) {
			const anchor = path.join(this.#dataDir, 'attachments')
			const absPath = path.resolve(this.#dataDir, ...outcome.removed.file.split('/'))
			if (absPath !== anchor && absPath.startsWith(anchor + path.sep)) {
				await unlink(absPath).catch((error) => {
					this.#logger?.warn?.(`task-hub: 删除附件文件 ${absPath} 失败：${error.message}`)
				})
				// Drop the per-task directory too when it is now empty (`rm`
				// refuses directories without `recursive`, so empty-check first).
				const taskDir = path.dirname(absPath)
				const entries = await readdir(taskDir).catch(() => null)
				if (entries !== null && entries.length === 0) {
					await rmdir(taskDir).catch(() => {})
				}
			} else {
				this.#logger?.warn?.(`task-hub: 附件路径越界，未删除文件：${outcome.removed.file}`)
			}
		}
		return { removed: outcome.removed, task: outcome.task }
	}

	/**
	 * Hand every `done` task of a finished batch to the `onCompleted` hook
	 * (the markdown writeback). Each call is wrapped: a mirror failure is
	 * logged and swallowed, it must never fail the completion itself.
	 * @param {object[]} tasks - finished tasks (any status; only `done` fires).
	 * @returns {Promise<void>} nothing.
	 */
	async #fireCompleted(tasks) {
		if (this.#onCompleted === null) return
		for (const done of tasks) {
			if (done === null || typeof done !== 'object' || done.status !== 'done') continue
			try {
				await this.#onCompleted(deepCopy(done))
			} catch (error) {
				this.#logger?.warn?.(`task-hub: 完成回调失败 ${done.id ?? ''}：${error instanceof Error ? error.message : String(error)}`)
			}
		}
	}

	/**
	 * Complete (or unverify) one task, spawn its next recurrence, unlock dependents.
	 *
	 * After a successful write, a `done` task is handed to the optional
	 * `onCompleted` hook (the markdown writeback). That hook is awaited but its
	 * failure is only logged: mirroring a note must never fail the completion.
	 *
	 * @param {string} id - task id.
	 * @param {string} [evidence] - verification evidence; empty means `unverified`.
	 * @returns {Promise<{task: object, spawned: object|null, unlocked: string[]}>} the outcome.
	 */
	async completeTask(id, evidence) {
		const result = await this.#mutate(async (draft) => {
			const task = draft.tasks.find((entry) => entry.id === id)
			if (task === undefined) throw fail('not-found', `task-hub: 找不到任务 ${id}`)
			return this.#completeInPlace(draft, task, evidence)
		})
		// The writeback hook fires for the finished task AND every cascaded
		// child that reached `done`: a note-sourced child must get its markdown
		// line ticked exactly like a manually finished task would.
		await this.#fireCompleted([result.task, ...(Array.isArray(result.cascaded) ? result.cascaded : [])])
		return result
	}

	/**
	 * Spawn the next instance of every finished recurring task that has none.
	 * This is the patrol's safety net for a spawn missed by a crash.
	 * @returns {Promise<object[]>} the spawned tasks.
	 */
	async spawnMissedRecurrence() {
		const state = this.read()
		const due = state.tasks.filter((task) => task.every !== null && task.every !== undefined
			&& task.status !== 'todo' && task.status !== 'doing' && task.status !== 'waiting' && task.status !== 'blocked'
			&& (task.spawned_id === null || task.spawned_id === undefined))
		if (due.length === 0) return []
		return this.#mutate(async (draft) => {
			const spawned = []
			for (const candidate of due) {
				const task = draft.tasks.find((entry) => entry.id === candidate.id)
				if (task === undefined || (task.spawned_id !== null && task.spawned_id !== undefined)) continue
				const child = this.#spawnNext(draft, task)
				if (child !== null) spawned.push(deepCopy(child))
			}
			return { spawned }
		}).then((result) => result.spawned ?? [])
	}

	/**
	 * Apply one escalation step to an overdue task.
	 * @param {string} id - task id.
	 * @param {Date} at - the instant the escalation happens.
	 * @returns {Promise<object|null>} the updated task, or null when nothing changed.
	 */
	async escalateTask(id, at) {
		return this.#mutate(async (draft) => {
			const task = draft.tasks.find((entry) => entry.id === id)
			if (task === undefined) return { task: null }
			const index = PRIORITIES.indexOf(task.priority)
			const nextPriority = PRIORITIES[Math.max(0, index - 1)] ?? 'P0'
			task.escalate_count = (task.escalate_count ?? 0) + 1
			task.priority = nextPriority
			task.remind_state = 'escalated'
			task.last_alert_at = toLocalIso(at)
			task.updated_at = toLocalIso(at)
			return { task: deepCopy(task) }
		})
	}

	/**
	 * Record that a reminder fired, without changing priority.
	 * @param {string} id - task id.
	 * @param {Date} at - the instant.
	 * @returns {Promise<void>} resolves when written.
	 */
	async markReminded(id, at) {
		await this.#mutate(async (draft) => {
			const task = draft.tasks.find((entry) => entry.id === id)
			if (task === undefined) return {}
			task.remind_state = 'fired'
			task.last_alert_at = toLocalIso(at)
			task.updated_at = toLocalIso(at)
			return {}
		})
	}

	/**
	 * Create, update, or archive a project.
	 * @param {'list'|'add'|'update'|'archive'} action - the operation.
	 * @param {object} [payload] - operation fields.
	 * @returns {Promise<{projects: object[]}>} the project list after the operation.
	 */
	async projects(action, payload = {}) {
		if (action === undefined || action === 'list') return { projects: this.projectsList() }
		if (!['add', 'update', 'archive'].includes(action)) {
			throw fail('invalid-input', `task-hub: 未知的 projects action「${action}」`)
		}
		const outcome = await this.#mutate(async (draft) => {
			if (action === 'add') {
				const project = this.#createProject(draft, payload)
				return { created: deepCopy(project) }
			}
			const project = draft.projects.find((entry) => entry.id === payload.id)
			if (project === undefined) throw fail('not-found', `task-hub: 找不到项目 ${payload.id}`)
			if (action === 'archive') {
				project.status = 'archived'
				return { updated: deepCopy(project) }
			}
			if (payload.name !== undefined) {
				const name = requireText(payload.name, 'name')
				if (draft.projects.some((entry) => entry.id !== project.id && entry.name === name)) {
					throw fail('invalid-project', `task-hub: 项目「${name}」已存在`)
				}
				project.name = name
			}
			if (payload.kind !== undefined) {
				if (!PROJECT_KINDS.includes(payload.kind)) throw fail('invalid-project', `task-hub: 未知项目分类「${payload.kind}」`)
				project.kind = payload.kind
			}
			// `null` clears the deadline; `undefined` leaves it untouched.
			if (payload.deadline !== undefined) project.deadline = payload.deadline === null || payload.deadline === '' ? null : payload.deadline
			if (payload.started_at !== undefined) project.started_at = payload.started_at === null || payload.started_at === '' ? null : String(payload.started_at)
			if (payload.notes !== undefined) project.notes = String(payload.notes)
			if (payload.color !== undefined) project.color = String(payload.color)
			if (payload.iteration !== undefined) project.iteration = payload.iteration
			if (payload.template_source !== undefined) project.template_source = payload.template_source
			if (payload.status !== undefined) {
				if (!['active', 'archived'].includes(payload.status)) throw fail('invalid-project', `task-hub: 未知项目状态「${payload.status}」`)
				project.status = payload.status
			}
			return { updated: deepCopy(project) }
		})
		return {
			projects: this.projectsList(),
			...(outcome.created === undefined ? {} : { created: outcome.created }),
			...(outcome.updated === undefined ? {} : { updated: outcome.updated }),
		}
	}

	/**
	 * Append one project to a draft.
	 * @param {object} draft - mutable state.
	 * @param {object} payload - project fields (`name` required).
	 * @returns {object} the created project.
	 */
	#createProject(draft, payload) {
		const name = requireText(payload?.name, 'name')
		if (draft.projects.some((project) => project.name === name)) {
			throw fail('invalid-project', `task-hub: 项目「${name}」已存在`)
		}
		const nextId = draft.projects.reduce((max, project) => {
			const match = /^p(\d+)$/.exec(project.id)
			return match === null ? max : Math.max(max, Number(match[1]))
		}, 0) + 1
		const nextOrder = draft.projects.reduce((max, project) => (
			typeof project.order === 'number' && Number.isFinite(project.order) ? Math.max(max, project.order + 1) : max
		), 0)
		// An explicit `order` is honoured (panel drag-and-drop / manual ordering).
		const requestedOrder = Number.isFinite(Number(payload?.order)) ? Math.trunc(Number(payload.order)) : null
		const project = normalizeProject({
			id: `p${nextId}`,
			name,
			kind: payload.kind,
			deadline: payload.deadline ?? null,
			started_at: payload.started_at ?? null,
			color: payload.color ?? PROJECT_COLORS[(nextId - 1) % PROJECT_COLORS.length],
			notes: payload.notes ?? '',
			created_at: toLocalIso(this.#now()),
			order: requestedOrder === null ? nextOrder : requestedOrder,
			template_source: payload.template_source ?? payload.templateSource ?? null,
		}, nextId - 1)
		draft.projects.push(project)
		return project
	}

	/**
	 * Create a project and its starter tasks in ONE write.
	 *
	 * Everything happens inside a single mutation, so a validation failure on any
	 * item leaves neither the project nor a partial task list on disk.
	 *
	 * @param {{project: object, items?: object[], sourceRef?: string}} input - project fields and task items.
	 * @returns {Promise<{project: object, tasks: object[]}>} the created project and tasks.
	 */
	async bootstrapProject(input = {}) {
		const items = Array.isArray(input.items) ? input.items : []
		return this.#mutate(async (draft) => {
			const project = this.#createProject(draft, input.project ?? {})
			const tasks = []
			for (const item of items) {
				const title = requireText(item?.title, 'title')
				const task = this.#buildTask(draft, {
					title,
					projects: [project.id],
					priority: item.priority,
					due: item.due,
					status: item.status,
					assignee: item.assignee,
					watch: item.watch,
					source: { type: 'chat', ref: input.sourceRef ?? 'bootstrap' },
				})
				draft.tasks.push(task)
				tasks.push(deepCopy(task))
			}
			return { project: deepCopy(project), tasks }
		})
	}

	/**
	 * Write company milestones onto projects in ONE mutation.
	 *
	 * `start` sets `started_at`, `to` sets `deadline`, `bringup` appends a line to
	 * `notes` (bring-up is not a date field of its own).
	 *
	 * @param {Array<{projectId: string, kind: string, date: string}>} items - milestones to apply.
	 * @returns {Promise<{updated: string[], skipped: object[], projects: object[]}>} the touched ids, skipped items and the ordered project list.
	 */
	async applyMilestones(items = []) {
		const list = Array.isArray(items) ? items : []
		const outcome = await this.#mutate(async (draft) => {
			const updated = []
			const skipped = []
			for (const item of list) {
				const projectId = typeof item?.projectId === 'string' ? item.projectId.trim() : ''
				const kind = typeof item?.kind === 'string' ? item.kind.trim() : ''
				const date = typeof item?.date === 'string' ? item.date.trim() : ''
				const project = draft.projects.find((entry) => entry.id === projectId)
				if (project === undefined || !['start', 'to', 'bringup'].includes(kind) || date.length === 0) {
					skipped.push({ projectId, kind, reason: project === undefined ? 'unknown-project' : 'invalid-item' })
					continue
				}
				if (kind === 'start') project.started_at = date
				else if (kind === 'to') project.deadline = date
				else {
					const line = `回片：${date}`
					const notes = typeof project.notes === 'string' ? project.notes : ''
					if (!notes.split('\n').includes(line)) project.notes = notes.length === 0 ? line : `${notes}\n${line}`
				}
				if (!updated.includes(project.id)) updated.push(project.id)
			}
			return { updated, skipped }
		})
		return { updated: outcome.updated ?? [], skipped: outcome.skipped ?? [], projects: this.projectsList() }
	}

	/**
	 * Write weekly-report activity weeks onto projects in ONE mutation.
	 *
	 * Each entry's `weeks` replaces the project's `active_weeks` (an empty array
	 * clears it); unknown project ids are skipped, not failed — a re-scan after
	 * projects were renamed must not break.
	 * @param {Array<{projectId: string, weeks: string[]}>} entries - activity per project.
	 * @returns {Promise<{updated: string[], skipped: object[], projects: object[]}>} touched ids, skipped ids and the ordered list.
	 */
	async applyActivity(entries = []) {
		const list = Array.isArray(entries) ? entries : []
		const outcome = await this.#mutate(async (draft) => {
			const updated = []
			const skipped = []
			for (const entry of list) {
				const projectId = typeof entry?.projectId === 'string' ? entry.projectId.trim() : ''
				const project = draft.projects.find((item) => item.id === projectId)
				if (project === undefined) {
					skipped.push({ projectId, reason: 'unknown-project' })
					continue
				}
				project.active_weeks = Array.isArray(entry.weeks)
					? [...new Set(entry.weeks.map((week) => String(week)))].sort()
					: []
				if (!updated.includes(project.id)) updated.push(project.id)
			}
			return { updated, skipped }
		})
		return { updated: outcome.updated ?? [], skipped: outcome.skipped ?? [], projects: this.projectsList() }
	}

	/**
	 * Rewrite project row order from an id sequence.
	 *
	 * Every listed, known id gets `order = index`; ids that are unknown or
	 * repeated are skipped, and projects missing from the list keep their
	 * current `order` (the spec's "缺的不动"). `GET /state` sorts by `order`
	 * then id, so a partial list still renders deterministically.
	 *
	 * @param {string[]} ids - project ids in the wanted row order.
	 * @returns {Promise<{projects: object[]}>} the ordered project list.
	 */
	async reorderProjects(ids) {
		if (!Array.isArray(ids)) throw fail('invalid-input', 'task-hub: ids 必须是数组')
		await this.#mutate(async (draft) => {
			const seen = new Set()
			ids.forEach((id, index) => {
				if (typeof id !== 'string' || seen.has(id)) return
				const project = draft.projects.find((entry) => entry.id === id)
				if (project === undefined) return
				seen.add(id)
				project.order = index
			})
			return {}
		})
		return { projects: this.projectsOrdered() }
	}

	/**
	 * Import confirmed intake candidates.
	 *
	 * Parents are resolved by `parentKey` first, so a child created later in the
	 * same batch can point at the parent created earlier in that batch. Entries
	 * whose `external_key` already exists are skipped (idempotent re-run).
	 *
	 * @param {object[]} items - candidate drafts.
	 * @returns {Promise<{created: object[], skipped: object[]}>} the created and skipped items.
	 */
	async importCandidates(items) {
		if (!Array.isArray(items)) throw fail('invalid-input', 'task-hub: items 必须是数组')
		return this.#mutate(async (draft) => {
			const created = []
			const skipped = []
			const byKey = new Map()
			for (const item of items) {
				if (!isRecord(item)) {
					skipped.push({ key: null, reason: 'invalid-item' })
					continue
				}
				if (typeof item.external_key === 'string' && item.external_key.length > 0
					&& draft.tasks.some((task) => task.external_key === item.external_key)) {
					skipped.push({ key: item.key ?? item.external_key, reason: 'exists' })
					continue
				}
				const parentId = item.parentKey !== undefined && byKey.has(item.parentKey) ? byKey.get(item.parentKey) : item.parent
				const task = this.#buildTask(draft, { ...item, parent: parentId ?? null })
				draft.tasks.push(task)
				if (item.key !== undefined) byKey.set(item.key, task.id)
				created.push(deepCopy(task))
			}
			return { created, skipped }
		})
	}

	/**
	 * Make sure today's snapshot exists (the patrol calls this even on days
	 * without a write).
	 * @returns {Promise<{created: boolean, path: string}>} whether a snapshot was written.
	 */
	async ensureDailySnapshot() {
		const target = this.#snapshotPath(this.#now())
		const exists = await stat(target).then(() => true, () => false)
		if (exists) return { created: false, path: target }
		const source = await stat(this.#filePath).then(() => true, () => false)
		if (!source) return { created: false, path: target }
		await mkdir(path.dirname(target), { recursive: true })
		try {
			await copyFile(this.#filePath, target, fsConstants.COPYFILE_EXCL)
		} catch (error) {
			if (error.code !== 'EEXIST') throw error
			return { created: false, path: target }
		}
		return { created: true, path: target }
	}

	/**
	 * Snapshot directories currently on disk (newest first).
	 * @returns {Promise<Array<{name: string, path: string, date: string, machine: string, mtimeMs: number}>>} the snapshots.
	 */
	async listSnapshots() {
		const entries = await readdir(this.backupDir, { withFileTypes: true }).catch((error) => {
			if (error.code === 'ENOENT') return []
			throw error
		})
		const snapshots = []
		for (const entry of entries) {
			if (!entry.isDirectory()) continue
			const match = /^(\d{4}-\d{2}-\d{2})@(.+)$/.exec(entry.name)
			if (match === null) continue
			const snapshotPath = path.join(this.backupDir, entry.name, 'tasks.json')
			const statResult = await stat(snapshotPath).catch(() => null)
			if (statResult === null) continue
			snapshots.push({ name: entry.name, path: snapshotPath, date: match[1], machine: match[2], mtimeMs: statResult.mtimeMs })
		}
		snapshots.sort((a, b) => (a.date === b.date ? b.mtimeMs - a.mtimeMs : b.date.localeCompare(a.date)))
		return snapshots
	}

	// --- internals -----------------------------------------------------------

	/** Run `fn` after every previously queued mutation settled. @param {Function} fn - work. @returns {Promise<unknown>} */
	#serialize(fn) {
		const run = this.#queue.then(fn, fn)
		this.#queue = run.then(() => undefined, () => undefined)
		return run
	}

	/** @returns {Promise<number|null>} target mtime, or null when the file is absent. */
	async #targetMtime() {
		const result = await stat(this.#filePath).catch((error) => {
			if (error.code === 'ENOENT') return null
			throw error
		})
		return result === null ? null : result.mtimeMs
	}

	/**
	 * `{mtimeMs, size}` of the data file, or null when absent.
	 * @returns {Promise<{mtimeMs: number, size: number}|null>} the stamp.
	 */
	async #targetStat() {
		const result = await stat(this.#filePath).catch((error) => {
			if (error.code === 'ENOENT') return null
			throw error
		})
		return result === null ? null : { mtimeMs: result.mtimeMs, size: result.size }
	}

	/** Remove a crash-left `tasks.json.tmp`; the main file is the truth. @returns {Promise<void>} */
	async #cleanupStaleTmp() {
		const tmp = `${this.#filePath}.tmp`
		const exists = await stat(tmp).then(() => true, () => false)
		if (!exists) return
		this.#logger?.warn?.('task-hub: 发现残留的 tasks.json.tmp（上次写入中断），已清理；主文件未受影响')
		await unlink(tmp).catch((error) => {
			this.#logger?.warn?.(`task-hub: 清理残留 tmp 失败：${error.message}`)
		})
	}

	/**
	 * Load the target, seeding or recovering as needed.
	 * @returns {Promise<void>}
	 */
	async #load() {
		const text = await readFile(this.#filePath, 'utf8').catch((error) => {
			if (error.code === 'ENOENT') return null
			throw error
		})
		if (text === null) {
			this.#state = seedState(this.#now)
			this.#state.meta.updated_by = this.#machineId
			await this.#writeAtomic(this.#state)
			this.#logger?.info?.(`task-hub: 初始化 ${this.#filePath}`)
			return
		}
		try {
			this.#state = normalizeState(JSON.parse(text))
			const stamp = await this.#targetStat()
			this.#mtimeMs = stamp === null ? null : stamp.mtimeMs
			this.#fileSize = stamp === null ? null : stamp.size
			return
		} catch (error) {
			await this.#recover(text, error)
		}
	}

	/**
	 * Preserve a corrupt target and restore the newest snapshot in place.
	 * @param {string} text - the raw bytes read.
	 * @param {Error} error - the parse/shape failure.
	 * @returns {Promise<void>}
	 */
	async #recover(text, error) {
		const preserved = path.join(this.#dataDir, `tasks.json.corrupt-${fileStamp(this.#now())}`)
		await writeFile(preserved, text, 'utf8').catch((writeError) => {
			this.#logger?.error?.(`task-hub: 无法保留损坏文件：${writeError.message}`)
		})
		const snapshots = await this.listSnapshots()
		let restored = null
		let recovered = null
		for (const snapshot of snapshots) {
			const raw = await readFile(snapshot.path, 'utf8').catch(() => null)
			if (raw === null) continue
			try {
				recovered = normalizeState(JSON.parse(raw))
				restored = snapshot.path
				break
			} catch {
				// Try the next-newest snapshot.
			}
		}
		if (recovered !== null) this.#state = recovered
		else if (this.#state === null) this.#state = seedState(this.#now)
		this.#recovery = {
			reason: 'corrupt-target',
			message: error instanceof Error ? error.message : String(error),
			preserved,
			restored_from: restored,
			at: toLocalIso(this.#now()),
		}
		this.#logger?.error?.(`task-hub: tasks.json 损坏（${this.#recovery.message}），已保留为 ${preserved}，恢复自 ${restored ?? '当前内存状态或空种子数据'}`)
		await this.#writeAtomic(this.#state)
	}

	/**
	 * Atomic write: tmp → copyFile → unlink, with the daily snapshot.
	 * @param {object} state - the state to persist.
	 * @returns {Promise<void>}
	 */
	async #writeAtomic(state) {
		await mkdir(this.#dataDir, { recursive: true })
		const tmp = `${this.#filePath}.tmp`
		const body = `${JSON.stringify(state, null, 2)}\n`
		await writeFile(tmp, body, 'utf8')
		try {
			await this.#snapshotFrom(tmp)
			await copyFile(tmp, this.#filePath)
		} catch (error) {
			await unlink(tmp).catch(() => {})
			throw error
		}
		await unlink(tmp).catch((error) => {
			this.#logger?.warn?.(`task-hub: 无法删除临时文件 ${tmp}（数据已写入成功）：${error.message}`)
		})
		const stamp = await this.#targetStat()
		this.#mtimeMs = stamp === null ? null : stamp.mtimeMs
		this.#fileSize = stamp === null ? null : stamp.size
	}

	/**
	 * Snapshot directory for one day and machine.
	 * @param {Date} date - the day.
	 * @returns {string} absolute path of the snapshot file.
	 */
	#snapshotPath(date) {
		return path.join(this.backupDir, `${dateStamp(date)}@${this.#machineId}`, 'tasks.json')
	}

	/**
	 * Refresh today's snapshot from a fresh write.
	 *
	 * The file name is one per day and machine, and it is refreshed on every
	 * successful write: a snapshot frozen at the first write of the day would
	 * protect nothing written afterwards, and the whole point of the snapshot is
	 * crash recovery (DESIGN §3.1/§8.1). Older days stay immutable.
	 *
	 * @param {string} source - file to copy (the tmp file, i.e. the new content).
	 * @returns {Promise<void>}
	 */
	async #snapshotFrom(source) {
		const target = this.#snapshotPath(this.#now())
		await mkdir(path.dirname(target), { recursive: true })
		await copyFile(source, target)
	}

	/** Delete snapshot directories older than `backupKeepDays`. @returns {Promise<void>} */
	async #pruneBackups() {
		const keep = this.#backupKeepDays
		if (!Number.isFinite(keep) || keep <= 0) return
		const cutoff = this.#now().getTime() - keep * 86_400_000
		const snapshots = await this.listSnapshots()
		const seen = new Set()
		for (const snapshot of snapshots) {
			if (seen.has(snapshot.name)) continue
			seen.add(snapshot.name)
			const stamp = Date.parse(`${snapshot.date}T00:00:00`)
			if (Number.isNaN(stamp) || stamp >= cutoff) continue
			await rm(path.join(this.backupDir, snapshot.name), { recursive: true, force: true }).catch((error) => {
				this.#logger?.warn?.(`task-hub: 清理旧快照 ${snapshot.name} 失败：${error.message}`)
			})
		}
	}

	/**
	 * Run one mutation against a deep copy and persist it.
	 * @param {(draft: object) => Promise<object>|object} mutator - work on the draft.
	 * @returns {Promise<object>} the mutator outcome plus `conflict`.
	 */
	async #mutate(mutator) {
		if (!this.#inited) throw fail('not-initialized', 'task-hub: store.init() 尚未完成')
		return this.#serialize(async () => {
			const { conflict } = await this.refresh()
			const draft = deepCopy(this.#state)
			const outcome = (await mutator(draft)) ?? {}
			draft.meta.updated_at = toLocalIso(this.#now())
			draft.meta.updated_by = this.#machineId
			await this.#writeAtomic(draft)
			this.#state = draft
			return { ...outcome, conflict }
		})
	}

	/**
	 * Resolve a project reference to an id.
	 * @param {object} state - state to search.
	 * @param {string} reference - id, full name, name token, or trailing name segment.
	 * @returns {string} the project id.
	 */
	#resolveProjectId(state, reference) {
		return resolveProjectId(state.projects, reference)
	}

	/**
	 * Infer project ids and cross-project tags from a title (IMPL-CONTRACT §2).
	 * @param {object} state - state to search.
	 * @param {string} title - task title.
	 * @returns {{projects: string[], tags: string[]}} the inference.
	 */
	#inferProjects(state, title) {
		return inferProjectRefs(state.projects, title)
	}

	/**
	 * Normalize the `projects` argument to project ids.
	 * @param {object} state - state to search.
	 * @param {unknown[]} references - ids, names, or tokens.
	 * @returns {string[]} deduplicated ids.
	 */
	#resolveProjects(state, references) {
		const ids = new Set()
		for (const reference of references) ids.add(this.#resolveProjectId(state, String(reference)))
		return [...ids]
	}

	/**
	 * Parse a due value: an offset-qualified ISO timestamp, a plain date, or
	 * Chinese text.
	 * @param {unknown} value - the due argument.
	 * @param {Date} now - reference instant.
	 * @param {object|null} rule - recurrence rule, used when `value` is absent.
	 * @returns {{due: string|null, rule: object|null}} the resolution.
	 */
	#resolveDue(value, now, rule) {
		if (value === null || value === undefined || value === '') {
			if (rule !== null) {
				const occurrence = nextOccurrence(rule, now, { inclusive: true })
				return { due: toLocalIso(occurrence), rule }
			}
			return { due: null, rule: null }
		}
		if (value instanceof Date) return { due: toLocalIso(value), rule }
		if (typeof value !== 'string') throw fail('invalid-input', 'task-hub: due 必须是时间文本或 ISO 时间戳')
		const text = value.trim()
		const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
		if (dateOnly !== null) {
			const parsed = new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]), 18, 0, 0, 0)
			if (!Number.isNaN(parsed.getTime())) return { due: toLocalIso(parsed), rule }
		}
		if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(text)) {
			const parsed = new Date(text.replace(' ', 'T'))
			if (!Number.isNaN(parsed.getTime())) return { due: toLocalIso(parsed), rule }
		}
		const result = parseTimeText(text, { now })
		if (result.at === null) {
			throw fail('invalid-time', `task-hub: 无法识别时间「${text}」；支持：2026-12-01、明天、周五18点、30分钟后、下周二前、工作日18点、每周一三五`)
		}
		return { due: result.iso, rule: result.rule ?? rule }
	}

	/**
	 * Build one task from user input.
	 * @param {object} draft - mutable state.
	 * @param {object} input - task fields.
	 * @returns {object} the new task.
	 */
	#buildTask(draft, input) {
		const now = this.#now()
		const stamp = toLocalIso(now)
		const title = requireText(input.title, 'title')
		const rule = input.every === null || input.every === undefined || input.every === ''
			? null
			: parseEveryRule(String(input.every), { now })
		if (input.every !== null && input.every !== undefined && input.every !== '' && rule === null) {
			throw fail('invalid-time', `task-hub: 无法识别周期规则「${input.every}」；支持：每天、工作日18点、每周一三五、每月5号`)
		}
		const { due } = this.#resolveDue(input.due, now, rule)
		// An explicit remind_at (e.g. the note's `scheduled` date) wins; otherwise
		// the reminder sits `remindLeadMin` before the due time.
		let remindAt = null
		if (typeof input.remind_at === 'string' && input.remind_at.trim().length > 0) {
			const parsed = new Date(input.remind_at)
			if (!Number.isNaN(parsed.getTime())) remindAt = toLocalIso(parsed)
		} else if (due !== null) {
			remindAt = toLocalIso(new Date(Date.parse(due) - this.#remindLeadMin * 60_000))
		}
		const inferred = this.#inferProjects(draft, title)
		const explicitProjects = Array.isArray(input.projects) && input.projects.length > 0
		const projects = explicitProjects ? this.#resolveProjects(draft, input.projects) : inferred.projects
		const tags = [...new Set([...(Array.isArray(input.tags) ? input.tags.map(String) : []), ...(explicitProjects ? [] : inferred.tags)])]
		const priority = input.priority === undefined ? 'P1' : String(input.priority).toUpperCase()
		if (!PRIORITIES.includes(priority)) throw fail('invalid-input', `task-hub: 未知优先级「${input.priority}」（P0/P1/P2）`)
		const depends = Array.isArray(input.depends) ? [...new Set(input.depends.map(String))] : []
		for (const id of depends) {
			if (!draft.tasks.some((task) => task.id === id)) throw fail('not-found', `task-hub: 依赖的任务 ${id} 不存在`)
		}
		let status = input.status === undefined ? 'todo' : String(input.status)
		if (!TASK_STATUSES.includes(status)) throw fail('invalid-input', `task-hub: 未知状态「${input.status}」`)
		const waitingOn = input.waiting_on === undefined || input.waiting_on === null ? null : String(input.waiting_on).trim()
		if (status === 'waiting' && (waitingOn === null || waitingOn.length === 0)) {
			throw fail('invalid-state', 'task-hub: waiting 状态必须填写 waiting_on（等谁/等什么）')
		}
		const acceptanceInput = input.acceptance
		const acceptance = typeof acceptanceInput === 'string'
			? { criteria: acceptanceInput, evidence: '' }
			: isRecord(acceptanceInput)
				? { criteria: String(acceptanceInput.criteria ?? ''), evidence: String(acceptanceInput.evidence ?? '') }
				: { criteria: '', evidence: '' }
		// `done` without evidence is not done: it lands in `unverified`.
		if (status === 'done' && acceptance.evidence.trim().length === 0) status = 'unverified'
		if (input.parent !== null && input.parent !== undefined) {
			if (!draft.tasks.some((task) => task.id === input.parent)) {
				throw fail('not-found', `task-hub: 父任务 ${input.parent} 不存在`)
			}
		}
		const task = emptyTask({
			id: `t${draft.meta.seq + 1}`,
			title,
			detail: input.detail === undefined ? '' : String(input.detail),
			projects,
			status,
			priority,
			due,
			remind_at: remindAt,
			every: rule === null ? null : String(input.every),
			every_parsed: rule,
			depends,
			waiting_on: waitingOn === null || waitingOn.length === 0 ? null : waitingOn,
			assignee: normalizeAssignee(input.assignee),
			watch: input.watch === true,
			source: isRecord(input.source) ? { type: String(input.source.type ?? 'chat'), ref: String(input.source.ref ?? '') } : { type: 'chat', ref: '' },
			acceptance,
			tags,
			created_at: stamp,
			updated_at: stamp,
			done_at: status === 'done' || status === 'unverified' ? stamp : null,
			parent: input.parent ?? null,
			external_key: input.external_key === undefined || input.external_key === null ? null : String(input.external_key),
			notes: Array.isArray(input.notes) ? input.notes.map(String) : [],
			lesson: input.lesson === undefined ? '' : String(input.lesson),
			session_id: input.session_id ?? null,
			time_spent_min: typeof input.time_spent_min === 'number' ? input.time_spent_min : 0,
		})
		draft.meta.seq += 1
		if (depends.length > 0 && status === 'todo') {
			const byId = new Map(draft.tasks.map((entry) => [entry.id, entry]))
			byId.set(task.id, task)
			if (!depsResolved(task, byId)) task.status = 'blocked'
		}
		return task
	}

	/**
	 * Apply one patch to a stored task, enforcing the state machine.
	 * @param {object} draft - mutable state.
	 * @param {object} task - the task to change.
	 * @param {object} patch - requested fields.
	 * @returns {void}
	 */
	#applyPatch(draft, task, patch) {
		const now = this.#now()
		if (patch.title !== undefined) task.title = requireText(patch.title, 'title')
		if (patch.detail !== undefined) task.detail = String(patch.detail)
		if (patch.priority !== undefined) {
			const priority = String(patch.priority).toUpperCase()
			if (!PRIORITIES.includes(priority)) throw fail('invalid-input', `task-hub: 未知优先级「${patch.priority}」`)
			task.priority = priority
		}
		if (patch.projects !== undefined) {
			if (!Array.isArray(patch.projects) || patch.projects.length === 0) throw fail('invalid-input', 'task-hub: projects 至少一个')
			task.projects = this.#resolveProjects(draft, patch.projects)
		}
		if (patch.tags !== undefined) {
			if (!Array.isArray(patch.tags)) throw fail('invalid-input', 'task-hub: tags 必须是数组')
			task.tags = [...new Set(patch.tags.map(String))]
		}
		if (patch.notes !== undefined) {
			if (!Array.isArray(patch.notes)) throw fail('invalid-input', 'task-hub: notes 必须是数组')
			task.notes = patch.notes.map(String)
		}
		if (patch.lesson !== undefined) task.lesson = String(patch.lesson)
		if (patch.waiting_on !== undefined) {
			task.waiting_on = patch.waiting_on === null ? null : String(patch.waiting_on).trim() || null
		}
		// `assignee` is trimmed/capped; `watch` accepts only a real boolean —
		// anything else is ignored so a malformed body cannot flip the flag.
		if (patch.assignee !== undefined) task.assignee = normalizeAssignee(patch.assignee)
		if (typeof patch.watch === 'boolean') task.watch = patch.watch
		if (patch.depends !== undefined) {
			if (!Array.isArray(patch.depends)) throw fail('invalid-input', 'task-hub: depends 必须是数组')
			const depends = [...new Set(patch.depends.map(String))]
			for (const id of depends) {
				if (id === task.id) throw fail('invalid-input', 'task-hub: 任务不能依赖自己')
				if (!draft.tasks.some((entry) => entry.id === id)) throw fail('not-found', `task-hub: 依赖的任务 ${id} 不存在`)
			}
			task.depends = depends
		}
		if (patch.parent !== undefined) {
			if (patch.parent !== null && !draft.tasks.some((entry) => entry.id === patch.parent)) {
				throw fail('not-found', `task-hub: 父任务 ${patch.parent} 不存在`)
			}
			task.parent = patch.parent
		}
		if (patch.acceptance !== undefined) {
			const value = patch.acceptance
			if (typeof value === 'string') task.acceptance = { ...task.acceptance, criteria: value }
			else if (isRecord(value)) {
				task.acceptance = {
					criteria: value.criteria === undefined ? task.acceptance.criteria : String(value.criteria),
					evidence: value.evidence === undefined ? task.acceptance.evidence : String(value.evidence),
				}
			} else throw fail('invalid-input', 'task-hub: acceptance 必须是字符串或对象')
		}
		if (patch.every !== undefined) {
			if (patch.every === null || patch.every === '') {
				task.every = null
				task.every_parsed = null
			} else {
				const rule = parseEveryRule(String(patch.every), { now })
				if (rule === null) throw fail('invalid-time', `task-hub: 无法识别周期规则「${patch.every}」`)
				task.every = String(patch.every)
				task.every_parsed = rule
			}
		}
		if (patch.due !== undefined) {
			const { due } = this.#resolveDue(patch.due, now, task.every_parsed ?? null)
			task.due = due
			if (patch.remind_at === undefined) {
				task.remind_at = due === null ? null : toLocalIso(new Date(Date.parse(due) - this.#remindLeadMin * 60_000))
			}
			task.remind_state = 'none'
			task.escalate_count = 0
			task.last_alert_at = null
		}
		if (patch.remind_at !== undefined) {
			if (patch.remind_at === null) task.remind_at = null
			else {
				const parsed = new Date(String(patch.remind_at))
				if (Number.isNaN(parsed.getTime())) throw fail('invalid-time', `task-hub: 无法识别提醒时间「${patch.remind_at}」`)
				task.remind_at = toLocalIso(parsed)
			}
			task.remind_state = 'none'
		}
		if (patch.external_key !== undefined) task.external_key = patch.external_key === null ? null : String(patch.external_key)
		if (patch.session_id !== undefined) task.session_id = patch.session_id
		if (patch.time_spent_min !== undefined) {
			if (typeof patch.time_spent_min !== 'number' || !Number.isFinite(patch.time_spent_min)) {
				throw fail('invalid-input', 'task-hub: time_spent_min 必须是数字')
			}
			task.time_spent_min = patch.time_spent_min
		}

		if (patch.status !== undefined) {
			const status = String(patch.status)
			if (!TASK_STATUSES.includes(status)) throw fail('invalid-input', `task-hub: 未知状态「${patch.status}」`)
			if (status === 'done' && task.acceptance.evidence.trim().length === 0) task.status = 'unverified'
			else task.status = status
		}
		if (task.status === 'waiting' && (task.waiting_on === null || task.waiting_on.length === 0)) {
			throw fail('invalid-state', 'task-hub: waiting 状态必须填写 waiting_on（等谁/等什么）')
		}
		// `waiting_on` only lives on waiting cards: a patch that moves a task out of
		// waiting (or sets a reason on a non-waiting card) drops the stale reason.
		if (task.status !== 'waiting' && typeof task.waiting_on === 'string' && task.waiting_on.length > 0
			&& (patch.status !== undefined || patch.waiting_on !== undefined)) {
			task.waiting_on = null
			this.#logger?.warn?.(`task-hub: ${task.id} 状态为 ${task.status}，已清空 waiting_on（只在 waiting 状态下有效）`)
		}
		if (task.status === 'done' && task.acceptance.evidence.trim().length === 0) task.status = 'unverified'
		// A task that arrives already finished (an external upsert) still
		// deserves a completion timestamp.
		if ((task.status === 'done' || task.status === 'unverified')
			&& (task.done_at === null || task.done_at === undefined)) {
			task.done_at = toLocalIso(now)
		}

		// A status patch that finishes the task cascades to its children too —
		// the drawer's status dropdown is a completion path like any other.
		// Reopened (`todo`) parents do NOT reopen their children.
		let cascaded = []
		if (patch.status !== undefined && (task.status === 'done' || task.status === 'unverified')) {
			const evidenceText = typeof task.acceptance?.evidence === 'string' ? task.acceptance.evidence.trim() : ''
			cascaded = this.#finishChildren(draft, task,
				evidenceText.length > 0 ? `随父任务 ${task.id} 完成` : '', new Set([task.id]))
		}

		if (patch.depends !== undefined) {
			const byId = new Map(draft.tasks.map((entry) => [entry.id, entry]))
			const resolved = depsResolved(task, byId)
			if (!resolved && (task.status === 'todo' || task.status === 'blocked')) task.status = 'blocked'
			else if (resolved && task.status === 'blocked') task.status = 'todo'
		}
		task.updated_at = toLocalIso(now)
		return cascaded
	}

	/**
	 * Mark one task finished, spawn its recurrence, unlock dependents.
	 * @param {object} draft - mutable state.
	 * @param {object} task - the task.
	 * @param {string} [evidence] - verification evidence.
	 * @returns {{task: object, spawned: object|null, unlocked: string[], conflict: false}} the outcome.
	 */
	#completeInPlace(draft, task, evidence, cascadedIds) {
		const now = this.#now()
		const stamp = toLocalIso(now)
		const text = typeof evidence === 'string' ? evidence.trim() : ''
		task.acceptance = { ...task.acceptance, evidence: text }
		task.status = text.length > 0 ? 'done' : 'unverified'
		task.done_at = stamp
		task.updated_at = stamp
		task.remind_state = 'none'
		// A finished task never carries a waiting reason (the wait is over).
		if (typeof task.waiting_on === 'string' && task.waiting_on.length > 0) task.waiting_on = null
		const spawned = this.#spawnNext(draft, task)
		const unlocked = []
		for (const other of draft.tasks) {
			if (other.id === task.id) continue
			if (!Array.isArray(other.depends) || !other.depends.includes(task.id)) continue
			if (other.status !== 'blocked') continue
			const byId = new Map(draft.tasks.map((entry) => [entry.id, entry]))
			if (depsResolved(other, byId)) {
				other.status = 'todo'
				other.updated_at = stamp
				unlocked.push(other.id)
			}
		}
		// Cascade: a finished parent finishes its whole subtree — a child left
		// open under a finished parent is a bookkeeping lie. The children's
		// evidence names the parent so each auto-completion stays traceable;
		// grandchildren recurse through #completeInPlace itself. `cascadedIds`
		// guards against parent cycles in a hand-edited file.
		const cascaded = this.#finishChildren(draft, task, text.length > 0 ? `随父任务 ${task.id} 完成` : '',
			cascadedIds ?? new Set([task.id]))
		return { task: deepCopy(task), spawned: spawned === null ? null : deepCopy(spawned), unlocked, cascaded, conflict: false }
	}

	/**
	 * Finish every open child of `task` and return deep copies of everything
	 * finished beneath it (all depths). Called by {@link #completeInPlace}
	 * and by the status-patch path of {@link #applyPatch}.
	 * @param {object} draft - mutable state.
	 * @param {object} task - the just-finished parent.
	 * @param {string} evidence - the children's evidence (names the parent).
	 * @param {Set<string>} cascadedIds - already-visited ids (cycle guard).
	 * @returns {object[]} deep copies of the finished descendants.
	 */
	#finishChildren(draft, task, evidence, cascadedIds) {
		const cascaded = []
		for (const child of draft.tasks) {
			if (child === task || child.parent !== task.id) continue
			if (child.status === 'done' || child.status === 'unverified') continue
			if (cascadedIds.has(child.id)) continue
			cascadedIds.add(child.id)
			// A force-finished child drops its waiting reason with it.
			if (typeof child.waiting_on === 'string' && child.waiting_on.length > 0) child.waiting_on = null
			const sub = this.#completeInPlace(draft, child, evidence, cascadedIds)
			cascaded.push(deepCopy(child), ...(Array.isArray(sub.cascaded) ? sub.cascaded : []))
		}
		return cascaded
	}

	/**
	 * Spawn the next instance of a recurring task and link it back.
	 * @param {object} draft - mutable state.
	 * @param {object} task - the finished recurring task.
	 * @returns {object|null} the spawned task, or null when the task does not recur.
	 */
	#spawnNext(draft, task) {
		if (task.every === null || task.every === undefined || task.every === '') return null
		// One successor per finished instance: re-completing a task (adding the
		// missing evidence, for example) must never spawn a second one.
		if (task.spawned_id !== null && task.spawned_id !== undefined) return null
		const rule = task.every_parsed ?? parseEveryRule(task.every, { now: this.#now() })
		if (rule === null) return null
		const from = task.done_at === null || task.done_at === undefined ? this.#now() : new Date(task.done_at)
		const next = nextOccurrence(rule, from)
		const due = toLocalIso(next)
		const stamp = toLocalIso(this.#now())
		const child = emptyTask({
			id: `t${draft.meta.seq + 1}`,
			title: task.title,
			detail: task.detail,
			projects: [...task.projects],
			status: 'todo',
			priority: task.priority,
			due,
			remind_at: due === null ? null : toLocalIso(new Date(Date.parse(due) - this.#remindLeadMin * 60_000)),
			every: task.every,
			every_parsed: rule,
			depends: [...task.depends],
			source: { ...task.source },
			acceptance: { criteria: task.acceptance.criteria, evidence: '' },
			tags: [...task.tags],
			// The next cycle keeps the same owner / watching flag.
			assignee: task.assignee ?? null,
			watch: task.watch === true,
			created_at: stamp,
			updated_at: stamp,
			parent: task.parent ?? null,
		})
		draft.meta.seq += 1
		draft.tasks.push(child)
		task.spawned_id = child.id
		this.#logger?.info?.(`task-hub: 周期任务 ${task.id} 完成，生成下一实例 ${child.id}（${formatRule(rule)}，due ${due}）`)
		return child
	}
}
