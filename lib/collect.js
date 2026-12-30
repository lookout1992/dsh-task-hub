/**
 * Read-only task intake.
 *
 * Two markdown sources, both parsed locally with no network and no model call:
 * 1. a directory of task notes (one file per task: filename is the title,
 *    YAML frontmatter carries status/priority/due/scheduled/tags);
 * 2. a rolling daily checklist file — a `- [ ]` list where TAB-indented
 *    children are sub-tasks of the preceding shallower item.
 *
 * The module ONLY reads. `collectCandidates()` never writes, never creates a
 * task, and never touches a markdown file: it returns candidates that the
 * panel shows and the user ticks (INGEST.md §3, red line "采集 ≠ 自动建任务").
 * The two writeback functions are phase-3 stubs that throw instead of writing.
 *
 * A hand-written YAML subset parser is used on purpose: no third-party
 * dependency, and the notes only use `key: scalar`, `key: [a, b]` and
 * `key:` + `  - item` blocks.
 */

import { readFile, readdir, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'

import { inferProjectRefs, resolveProjectId } from './store.js'
import { toLocalIso } from './timeparse.js'

/**
 * Root that source references are made relative to. Empty by default: set it
 * (or pass explicit source paths) when the sources live under one tree.
 */
export const SOURCE_ROOT = ''

/** Directory holding one task note per file (configure via `taskNotesDir`). */
export const DEFAULT_TASKNOTES_DIR = ''

/** The rolling daily checklist (configure via `dailyFile`). */
export const DEFAULT_DAILY_FILE = ''

/** Frontmatter priority → task priority. */
const PRIORITY_MAP = Object.freeze({ high: 'P0', normal: 'P1', low: 'P2' })

/** One markdown checkbox line. */
const CHECKBOX = /^([\t ]*)[-*]\s*\[([ xX])\]\s*(.*)$/

/** Wording that usually marks a planning memo rather than a task (INGEST §7.1 #2). */
const MEMO_HINT = /接下来的?项目|备忘|规划一下|计划一下/

/** First 8 hex characters of the SHA-1 of a string. @param {string} text - input. @returns {string} */
export function shortHash(text) {
	return createHash('sha1').update(String(text)).digest('hex').slice(0, 8)
}

/** Remove one layer of matching quotes. @param {string} value - raw scalar. @returns {string} */
export function unquote(value) {
	const text = String(value).trim()
	if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
		return text.slice(1, -1)
	}
	return text
}

/**
 * Parse an inline flow list (`[a, b]`, `["alpha"]`, `[]`).
 * @param {string} value - the bracket expression.
 * @returns {string[]} the items, unquoted.
 */
export function parseFlowList(value) {
	const text = value.trim()
	if (!text.startsWith('[') || !text.endsWith(']')) return []
	const inner = text.slice(1, -1).trim()
	if (inner.length === 0) return []
	const items = []
	let current = ''
	let quote = null
	for (const char of inner) {
		if (quote !== null) {
			current += char
			if (char === quote) quote = null
			continue
		}
		if (char === '"' || char === "'") {
			quote = char
			current += char
			continue
		}
		if (char === ',') {
			items.push(unquote(current))
			current = ''
			continue
		}
		current += char
	}
	items.push(unquote(current))
	return items.map((item) => item.trim()).filter((item) => item.length > 0)
}

/**
 * Parse the leading `---` YAML block of one markdown file.
 *
 * Supported shapes: `key: value`, `key: [a, b]`, `key:` followed by
 * `  - item` lines, comments, and blank lines. Anything else is ignored rather
 * than guessed: a task note never needs more.
 *
 * @param {string} text - file content.
 * @returns {{data: Record<string, unknown>, body: string}} the frontmatter and the body.
 */
export function parseFrontmatter(text) {
	const source = String(text).replace(/^\uFEFF/, '')
	if (!source.startsWith('---')) return { data: {}, body: source }
	const lines = source.split(/\r?\n/)
	let end = -1
	for (let index = 1; index < lines.length; index++) {
		if (/^---\s*$/.test(lines[index])) {
			end = index
			break
		}
	}
	if (end === -1) return { data: {}, body: source }
	const data = {}
	let key = null
	for (let index = 1; index < end; index++) {
		const line = lines[index]
		if (line.trim().length === 0 || /^\s*#/.test(line)) continue
		const item = /^\s*-\s*(.*)$/.exec(line)
		if (item !== null && key !== null) {
			if (!Array.isArray(data[key])) data[key] = []
			data[key].push(unquote(item[1]))
			continue
		}
		const pair = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line)
		if (pair === null) continue
		key = pair[1]
		const rest = pair[2].trim()
		if (rest.length === 0) {
			data[key] = []
			continue
		}
		if (rest.startsWith('[')) {
			data[key] = parseFlowList(rest)
			continue
		}
		if (/^(true|false)$/i.test(rest)) {
			data[key] = /^true$/i.test(rest)
			continue
		}
		data[key] = unquote(rest)
	}
	return { data, body: lines.slice(end + 1).join('\n') }
}

/**
 * Normalize a frontmatter project value to a bare token:
 * `"alpha"` → `alpha`, `"[[beta]]"` → `beta`, `Gamma` → `Gamma`.
 * @param {unknown} value - raw value.
 * @returns {string|null} the token, or null when the value names nothing.
 */
export function normalizeProjectRef(value) {
	let text = unquote(String(value ?? '')).trim()
	if (text.length === 0) return null
	const wiki = /^\[\[([^\]]+)\]\]$/.exec(text)
	if (wiki !== null) text = wiki[1].trim()
	const link = /^\[([^\]]+)\]\([^)]*\)$/.exec(text)
	if (link !== null) text = link[1].trim()
	text = text.replace(/^#/, '').replace(/^"+|"+$/g, '').trim()
	return text.length === 0 ? null : text
}

/**
 * Path relative to {@link SOURCE_ROOT} when the file lives under it, using
 * native separators; otherwise the absolute path.
 * @param {string} file - absolute path.
 * @returns {string} the reference path.
 */
export function referencePath(file) {
	const resolved = path.resolve(file)
	if (SOURCE_ROOT === '') return resolved
	const root = path.resolve(SOURCE_ROOT)
	if (resolved.toLowerCase().startsWith(`${root.toLowerCase()}${path.sep}`)) {
		return resolved.slice(root.length + 1)
	}
	return resolved
}

/** Idempotency key of one note file. @param {string} referencePathValue - path from {@link referencePath}. @returns {string} */
export function externalKeyOfNote(referencePathValue) {
	return `note:${referencePathValue}`
}

/** Idempotency key of one daily-checklist line (line numbers drift, text does not). @param {string} referencePathValue - path. @param {string} lineText - raw item text. @returns {string} */
export function externalKeyOfDaily(referencePathValue, lineText) {
	return `note:${referencePathValue}#${shortHash(String(lineText).trim())}`
}

/**
 * Title key used for duplicate detection: case-folded, punctuation and
 * whitespace removed.
 * @param {string} title - task title.
 * @returns {string} the comparison key.
 */
export function titleKey(title) {
	return String(title)
		.toLowerCase()
		.replace(/[\s\u3000]/g, '')
		.replace(/[《》【】\[\]()（）{}<>:：;；,，.。、!！?？'"“”‘’`~·\-—_/\\|]/g, '')
}

/**
 * Parse one TaskNotes file.
 * @param {string} text - file content.
 * @param {string} fileName - file name (its stem is the title).
 * @returns {object} the normalized record.
 */
export function parseTaskNote(text, fileName) {
	const { data, body } = parseFrontmatter(text)
	const title = String(fileName).replace(/\.md$/i, '')
	const rawStatus = typeof data.status === 'string' ? data.status.toLowerCase() : ''
	const tags = (Array.isArray(data.tags) ? data.tags.map(String) : [])
		.filter((tag) => tag !== 'tasks')
	const projectRefs = (Array.isArray(data.projects) ? data.projects : [])
		.map(normalizeProjectRef)
		.filter((ref) => ref !== null)
	return {
		file: fileName,
		title,
		rawStatus: rawStatus.length === 0 ? null : rawStatus,
		status: rawStatus === 'done' ? 'done' : 'open',
		priority: PRIORITY_MAP[String(data.priority ?? 'normal').toLowerCase()] ?? 'P1',
		due: typeof data.due === 'string' && data.due.length > 0 ? data.due : null,
		scheduled: typeof data.scheduled === 'string' && data.scheduled.length > 0 ? data.scheduled : null,
		completed: typeof data.completedDate === 'string' && data.completedDate.length > 0 ? data.completedDate : null,
		dateCreated: typeof data.dateCreated === 'string' ? data.dateCreated : null,
		dateModified: typeof data.dateModified === 'string' ? data.dateModified : null,
		tags,
		projectRefs,
		body: String(body).trim(),
	}
}

/**
 * Scan every task note in one directory (read-only).
 * @param {string} dir - absolute directory.
 * @returns {Promise<{dir: string, records: object[], mtimeMs: number, open: number, done: number}>} the scan.
 */
export async function scanTaskNotes(dir = DEFAULT_TASKNOTES_DIR) {
	const entries = await readdir(dir, { withFileTypes: true })
	const names = entries
		.filter((entry) => entry.isFile() && /\.md$/i.test(entry.name))
		.map((entry) => entry.name)
		.sort()
	const records = []
	let mtimeMs = 0
	for (const name of names) {
		const file = path.join(dir, name)
		const [text, info] = await Promise.all([readFile(file, 'utf8'), stat(file)])
		mtimeMs = Math.max(mtimeMs, info.mtimeMs)
		records.push({ ...parseTaskNote(text, name), path: file, mtimeMs: info.mtimeMs })
	}
	const done = records.filter((record) => record.status === 'done').length
	return { dir, records, mtimeMs, open: records.length - done, done }
}

/**
 * Width of an indentation prefix, where a TAB is one level and two spaces are
 * one level.
 * @param {string} prefix - leading whitespace.
 * @returns {number} the indent depth.
 */
export function indentDepth(prefix) {
	let tabs = 0
	let spaces = 0
	for (const char of prefix) {
		if (char === '\t') tabs += 1
		else spaces += 1
	}
	return tabs + Math.floor(spaces / 2)
}

/**
 * Parse the rolling daily checklist.
 * @param {string} text - file content.
 * @param {string} reference - the file's reference path (for keys).
 * @returns {{items: object[], stats: object}} the items and their counts.
 */
export function parseDailyText(text, reference) {
	const lines = String(text).split(/\r?\n/)
	const items = []
	const stack = []
	for (let index = 0; index < lines.length; index++) {
		const match = CHECKBOX.exec(lines[index])
		if (match === null) continue
		const level = indentDepth(match[1])
		const checked = match[2].toLowerCase() === 'x'
		const rawText = match[3].trim()
		if (rawText.length === 0) continue
		const title = rawText.replace(/[:：]\s*$/, '').trim()
		while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop()
		const parent = stack.length > 0 ? stack[stack.length - 1] : null
		const item = {
			line: index + 1,
			level,
			checked,
			rawText,
			title,
			parentLine: parent === null ? null : parent.line,
			parentIndex: parent === null ? null : items.indexOf(parent),
			externalKey: externalKeyOfDaily(reference, rawText),
			reference: `${reference}#L${index + 1}`,
			sourceRef: `${reference}#L${index + 1}`,
		}
		items.push(item)
		stack.push(item)
	}
	const topLevel = items.filter((item) => item.parentLine === null).length
	const unchecked = items.filter((item) => !item.checked)
	return {
		items,
		stats: {
			total: items.length,
			top_level: topLevel,
			children: items.length - topLevel,
			checked: items.length - unchecked.length,
			unchecked: unchecked.length,
			top_level_unchecked: unchecked.filter((item) => item.parentLine === null).length,
		},
	}
}

/**
 * Read and parse the daily checklist (read-only).
 * @param {string} file - absolute file path.
 * @returns {Promise<{path: string, reference: string, mtimeMs: number, items: object[], stats: object}>} the scan.
 */
export async function scanDailyFile(file = DEFAULT_DAILY_FILE) {
	const [text, info] = await Promise.all([readFile(file, 'utf8'), stat(file)])
	const reference = referencePath(file)
	const parsed = parseDailyText(text, reference)
	return { path: file, reference, mtimeMs: info.mtimeMs, items: parsed.items, stats: parsed.stats }
}

/**
 * Convert a plain `YYYY-MM-DD` (or an ISO timestamp) into a due timestamp at
 * the given clock time.
 * @param {string|null} value - the date text.
 * @param {number} hour - local hour.
 * @param {number} minute - local minute.
 * @returns {string|null} the timestamp, or null.
 */
export function dateToDue(value, hour, minute) {
	if (typeof value !== 'string' || value.trim().length === 0) return null
	const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim())
	if (dateOnly !== null) {
		return toLocalIso(new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]), hour, minute, 0, 0))
	}
	const stamp = new Date(value)
	if (Number.isNaN(stamp.getTime())) return null
	stamp.setHours(hour, minute, 0, 0)
	return toLocalIso(stamp)
}

/** The file part of one external key. @param {string|null} key - external key. @returns {string|null} */
function sourceFileOfKey(key) {
	if (typeof key !== 'string' || !key.startsWith('note:')) return null
	const body = key.slice('note:'.length)
	const hash = body.indexOf('#')
	return hash === -1 ? body : body.slice(0, hash)
}

/**
 * Compare the fields intake owns between an existing task and a draft.
 * @param {object} task - existing task.
 * @param {object} draft - candidate draft.
 * @returns {boolean} whether they already agree.
 */
function fieldsAgree(task, draft) {
	if (task.title !== draft.title) return false
	if (task.due !== (draft.due ?? null)) return false
	if (task.priority !== draft.priority) return false
	const existingProjects = [...(task.projects ?? [])].sort().join(',')
	const draftProjects = [...(draft.projects ?? [])].sort().join(',')
	if (existingProjects !== draftProjects) return false
	const existingTags = [...(task.tags ?? [])].sort().join(',')
	const draftTags = [...(draft.tags ?? [])].sort().join(',')
	return existingTags === draftTags
}

/**
 * Collect intake candidates from the markdown sources. Never writes.
 *
 * @param {object} options - collection options.
 * @param {{read: () => {projects: object[], tasks: object[]}}} options.store - store (read only).
 * @param {'all'|'notes'|'daily'} [options.source] - which sources to scan.
 * @param {string} [options.taskNotesDir] - task notes directory (must be configured).
 * @param {string} [options.dailyFile] - daily checklist file (must be configured).
 * @returns {Promise<{ok: boolean, candidates: object[], counts: object, scanned: object, errors?: object[]}>} the candidates.
 */
export async function collectCandidates(options = {}) {
	const store = options.store
	if (store === undefined) throw new Error('task-hub: collectCandidates 需要 store（只读）')
	const source = options.source ?? 'all'
	if (!['all', 'notes', 'daily'].includes(source)) {
		throw new Error(`task-hub: 未知采集源「${source}」（all/notes/daily）`)
	}
	const state = store.read()
	const projects = state.projects
	const tasks = state.tasks
	// Trailing name segments of every project: a title naming several of them
	// is probably a cross-project item.
	const projectTokens = projects
		.map((project) => String(project?.name ?? '').split('/').filter((part) => part.trim().length > 0).pop())
		.filter((token) => typeof token === 'string' && token.length > 1)

	const byKey = new Map()
	const byTitle = new Map()
	for (const task of tasks) {
		if (typeof task.external_key === 'string' && task.external_key.length > 0) byKey.set(task.external_key, task)
		const key = titleKey(task.title)
		if (!byTitle.has(key)) byTitle.set(key, [])
		byTitle.get(key).push(task)
	}

	const drafts = []
	const scanned = { notes: null, daily: null, read_only: true }
	const errors = []

	if (source === 'all' || source === 'notes') {
		const notesDir = options.taskNotesDir ?? DEFAULT_TASKNOTES_DIR
		let notes = null
		if (notesDir === '') {
			errors.push({ source: 'notes', reason: 'not-configured', message: '未配置 taskNotesDir（插件配置的 collect.taskNotesDir）' })
			scanned.notes = { dir: '', files: 0, open: 0, done: 0, mtimeMs: 0, error: true }
		} else {
			try {
				notes = await scanTaskNotes(notesDir)
			} catch (error) {
				// A missing or unreadable source must not hide the other sources.
				errors.push({ source: 'notes', reason: 'read-failed', message: `读取任务笔记目录失败（${notesDir}）：${error instanceof Error ? error.message : String(error)}` })
				scanned.notes = { dir: notesDir, files: 0, open: 0, done: 0, mtimeMs: 0, error: true }
			}
		}
		if (notes !== null) {
			scanned.notes = { dir: notes.dir, files: notes.records.length, open: notes.open, done: notes.done, mtimeMs: notes.mtimeMs }
			for (const record of notes.records) {
				// Only unfinished notes become cards (INGEST §7.2).
				if (record.status !== 'open') continue
				const reference = referencePath(record.path)
				const flags = []
				let projectIds = []
				for (const ref of record.projectRefs) {
					try {
						projectIds.push(resolveProjectId(projects, ref))
					} catch {
						flags.push(`unknown-project:${ref}`)
					}
				}
				projectIds = [...new Set(projectIds)]
				const inferred = inferProjectRefs(projects, record.title)
				if (projectIds.length === 0) projectIds = inferred.projects
				const tags = [...new Set([...record.tags, ...(record.projectRefs.length === 0 ? inferred.tags : [])])]
				if (MEMO_HINT.test(record.title)) flags.push('maybe-memo')
				const titleLower = record.title.toLowerCase()
				if (projectTokens.filter((token) => titleLower.includes(token.toLowerCase())).length >= 2) flags.push('multi-project-title')
				drafts.push({
				key: externalKeyOfNote(reference),
				origin: 'notes',
				external_key: externalKeyOfNote(reference),
				flags,
				draft: {
					title: record.title,
					projects: projectIds,
					priority: record.priority,
					status: 'todo',
					due: dateToDue(record.due, 18, 0),
					remind_at: dateToDue(record.scheduled, 9, 0),
					tags,
					source: { type: 'note', ref: reference },
					external_key: externalKeyOfNote(reference),
				},
				fileStatus: record.status,
				mtimeMs: record.mtimeMs,
			})
			}
		}
	}

	if (source === 'all' || source === 'daily') {
		const dailyFile = options.dailyFile ?? DEFAULT_DAILY_FILE
		let daily = null
		if (dailyFile === '') {
			errors.push({ source: 'daily', reason: 'not-configured', message: '未配置 dailyFile（插件配置的 collect.dailyFile）' })
			scanned.daily = { path: '', reference: '', total: 0, top_level: 0, children: 0, checked: 0, unchecked: 0, top_level_unchecked: 0, mtimeMs: 0, error: true }
		} else {
			try {
				daily = await scanDailyFile(dailyFile)
			} catch (error) {
				errors.push({ source: 'daily', reason: 'read-failed', message: `读取每日清单失败（${dailyFile}）：${error instanceof Error ? error.message : String(error)}` })
				scanned.daily = { path: dailyFile, reference: dailyFile, total: 0, top_level: 0, children: 0, checked: 0, unchecked: 0, top_level_unchecked: 0, mtimeMs: 0, error: true }
			}
		}
		if (daily !== null) {
		scanned.daily = { path: daily.path, reference: daily.reference, ...daily.stats, mtimeMs: daily.mtimeMs }
		const byLine = new Map(daily.items.map((item) => [item.line, item]))
		const keyByLine = new Map()
		const draftByLine = new Map()
		for (const item of daily.items) {
			if (item.checked) continue
			const parent = item.parentLine === null ? null : byLine.get(item.parentLine)
			const parentIncluded = parent !== null && parent !== undefined && !parent.checked
			const inferred = inferProjectRefs(projects, item.title)
			const flags = []
			if (MEMO_HINT.test(item.title)) flags.push('maybe-memo')
			if (item.level > 0 && !parentIncluded) flags.push('orphan-child')
			if (/^!\[\[.*\]\]$/.test(item.title)) flags.push('image-embed')
			// A sub-item whose own text names no project inherits the parent's
			// projects and tags — the indent hierarchy carries the context.
			const parentDraft = parentIncluded ? draftByLine.get(parent.line) : null
			const itemNamesProject = projectTokens.some((token) => item.title.toLowerCase().includes(token.toLowerCase()))
			const inherit = parentDraft !== null && parentDraft !== undefined && !itemNamesProject
			const projectIds = inherit ? [...parentDraft.projects] : inferred.projects
			const tags = inherit ? [...new Set([...inferred.tags, ...parentDraft.tags])] : inferred.tags
			const key = item.externalKey
			keyByLine.set(item.line, key)
			const draft = {
				title: item.title,
				projects: projectIds,
				// The file carries no priority, so every line starts at P1
				// (sub-items inherited their parent's priority, also P1).
				priority: 'P1',
				status: 'todo',
				due: null,
				remind_at: null,
				tags,
				source: { type: 'note', ref: item.sourceRef },
				external_key: key,
				parentKey: parentIncluded ? keyByLine.get(parent.line) ?? null : null,
				parentLine: parentIncluded ? parent.line : null,
			}
			draftByLine.set(item.line, draft)
			drafts.push({
				key,
				origin: 'daily',
				external_key: key,
				flags,
				draft,
				fileStatus: 'open',
				mtimeMs: daily.mtimeMs,
			})
		}
		}
	}

	const candidates = []
	const counts = { new: 0, update: 0, duplicate: 0, unchanged: 0 }
	for (const entry of drafts) {
		const existing = byKey.get(entry.external_key)
		let classification
		if (existing !== undefined) {
			classification = fieldsAgree(existing, entry.draft)
				? { kind: 'unchanged' }
				: { kind: 'update', target: existing, reason: 'external-key-fields-changed' }
		} else {
			const sameTitle = byTitle.get(titleKey(entry.draft.title)) ?? []
			const sameFile = sameTitle.find((task) => sourceFileOfKey(task.external_key) === sourceFileOfKey(entry.external_key))
			if (sameFile !== undefined) {
				classification = { kind: 'duplicate', target: sameFile, reason: 'same-source-title' }
			} else if (sameTitle.length > 0) {
				classification = { kind: 'duplicate', target: sameTitle[0], reason: 'cross-source-title' }
			} else {
				classification = { kind: 'new', reason: 'no-match' }
			}
		}
		counts[classification.kind] += 1
		if (classification.kind === 'unchanged') continue
		candidates.push({
			key: entry.key,
			external_key: entry.external_key,
			kind: classification.kind,
			origin: entry.origin,
			source: entry.draft.source,
			title: entry.draft.title,
			draft: entry.draft,
			target: classification.target === undefined
				? null
				: { id: classification.target.id, title: classification.target.title, status: classification.target.status },
			reason: classification.reason,
			flags: entry.flags ?? [],
			mtimeMs: entry.mtimeMs,
		})
	}

	const diagnostics = {
		notes: counts.unchanged,
		candidates: candidates.length,
		sources: [
			scanned.notes === null ? null : 'notes',
			scanned.daily === null ? null : 'daily',
		].filter((entry) => entry !== null),
	}
	const payload = { ok: true, candidates, counts, scanned, diagnostics, errors }
	if (errors.length > 0) payload.errors = errors
	return payload
}

/**
 * Commit selected candidates.
 *
 * `update` candidates patch the matched task's intake-owned fields; `new` and
 * `duplicate` candidates create a task (ticking a suspected duplicate is the
 * user saying "this one is separate"). Parents are created before their
 * children because candidates are still in document order.
 *
 * @param {object} options - commit options.
 * @param {object} options.store - the store.
 * @param {string[]} options.keys - candidate keys ticked by the user.
 * @param {'all'|'notes'|'daily'} [options.source] - which sources to rescan.
 * @param {string} [options.taskNotesDir] - TaskNotes directory override.
 * @param {string} [options.dailyFile] - daily checklist override.
 * @returns {Promise<{ok: true, created: object[], updated: object[], skipped: object[]}>} the outcome.
 */
export async function commitCandidates(options) {
	const store = options.store
	if (store === undefined) throw new Error('task-hub: commitCandidates 需要 store')
	const keys = Array.isArray(options.keys) ? options.keys.map(String) : []
	if (keys.length === 0) throw new Error('task-hub: 没有选中任何候选')
	const collected = await collectCandidates({
		store,
		source: options.source ?? 'all',
		taskNotesDir: options.taskNotesDir,
		dailyFile: options.dailyFile,
	})
	const wanted = new Set(keys)
	const chosen = collected.candidates.filter((candidate) => wanted.has(candidate.key))
	const unknown = keys.filter((key) => !chosen.some((candidate) => candidate.key === key))
	const created = []
	const updated = []
	const skipped = unknown.map((key) => ({ key, reason: 'not-found-in-rescan' }))
	const idByKey = new Map()
	for (const candidate of chosen) {
		if (candidate.kind === 'update' && candidate.target !== null) {
			const patch = {
				title: candidate.draft.title,
				projects: candidate.draft.projects,
				priority: candidate.draft.priority,
				due: candidate.draft.due,
				tags: candidate.draft.tags,
			}
			// Intake-owned fields follow the source when the user ticks an update:
			// a requirement that moved to `done` (or was reassigned) must land as
			// such. `notes` is deliberately left alone — those are user notes.
			if (candidate.draft.status !== undefined && candidate.draft.status !== candidate.target.status) {
				patch.status = candidate.draft.status
			}
			if (candidate.draft.acceptance !== undefined) patch.acceptance = candidate.draft.acceptance
			if (candidate.draft.assignee !== undefined) patch.assignee = candidate.draft.assignee
			if (typeof candidate.draft.watch === 'boolean') patch.watch = candidate.draft.watch
			const result = await store.updateTask(candidate.target.id, patch)
			updated.push({ key: candidate.key, id: result.task.id, title: result.task.title })
			idByKey.set(candidate.key, result.task.id)
			continue
		}
		const parentKey = candidate.draft.parentKey ?? null
		const parent = parentKey === null ? null : (idByKey.get(parentKey) ?? null)
		const result = await store.addTask({
			title: candidate.draft.title,
			projects: candidate.draft.projects,
			priority: candidate.draft.priority,
			// External rows can arrive as `todo` (empty status) or `doing`.
			status: candidate.draft.status ?? 'todo',
			due: candidate.draft.due,
			remind_at: candidate.draft.remind_at,
			tags: candidate.draft.tags,
			assignee: candidate.draft.assignee ?? undefined,
			watch: candidate.draft.watch === true,
			notes: Array.isArray(candidate.draft.notes) ? candidate.draft.notes : undefined,
			acceptance: candidate.draft.acceptance,
			source: candidate.draft.source,
			external_key: candidate.external_key,
			parent: parent ?? undefined,
		})
		created.push({ key: candidate.key, id: result.task.id, title: result.task.title })
		idByKey.set(candidate.key, result.task.id)
	}
	return { ok: true, created, updated, skipped }
}

/**
 * Backwards-compatible alias for {@link writebackTaskNoteDone}.
 *
 * The real implementation lives in `lib/writeback.js` (phase 3); it is imported
 * lazily so the parser module stays free of write code and the two modules
 * cannot form a static cycle.
 *
 * @param {{file: string, date?: string}} options - target file and completion date.
 * @returns {Promise<{written: boolean, file: string, reason?: string}>} the outcome.
 */
export async function writebackTaskNoteDone(options) {
	const { markTaskNoteDone } = await import('./writeback.js')
	return markTaskNoteDone(options)
}

/**
 * Backwards-compatible alias for the daily-checklist writeback.
 *
 * Located by `external_key` text hash (line numbers drift, text does not); the
 * implementation lives in `lib/writeback.js`.
 *
 * @param {{file: string, externalKey?: string, hash?: string, line?: number}} options - target file and locator.
 * @returns {Promise<{written: boolean, file: string, line?: number, reason?: string}>} the outcome.
 */
export async function writebackDailyCheckbox(options) {
	const { tickDailyCheckbox } = await import('./writeback.js')
	return tickDailyCheckbox(options)
}
