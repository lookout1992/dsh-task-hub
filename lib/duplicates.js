/**
 * Cross-source duplicate detection (read-only).
 *
 * The same FILE never yields duplicates against itself: two rows of one
 * spreadsheet, two lines of one daily note, two items of one list are
 * different tasks by definition. A pair can only come from two different
 * documents, whose titles are equal or nearly equal (small edit distance) and
 * which share at least one project.
 *
 * The scan covers every open task plus the tasks finished within the last 30
 * days; it is a local O(n²) pass with a cheap pre-filter, which is fine for a
 * personal board (a few hundred tasks).
 */

import { isOpenTask } from './store.js'
import { stripProjectPrefix } from './projects.js'
import { toLocalIso } from './timeparse.js'

/** Window in which recently finished tasks still participate. */
export const RECENT_DONE_DAYS = 30

/** Title length from which near-titles are compared. */
export const SIMILAR_MIN_LENGTH = 8

/** Maximum edit distance for "similar". */
export const SIMILAR_MAX_DISTANCE = 2

/** Above this many candidates the scan only compares within one project. */
export const LARGE_BOARD = 2000

/** Default number of reported pairs. */
export const DUPLICATE_LIMIT_DEFAULT = 50

/** Leading list numbering: `1. ` / `2、` / `3) `. */
const LIST_NUMBERING = /^\d+[.、)）]\s*/

/**
 * Normalize a reference path for document comparison: slash direction and case
 * do not matter on Windows.
 * @param {string} raw - the raw path/URL head.
 * @returns {string} the normalized key body.
 */
function normalizeReference(raw) {
	return String(raw).trim().replace(/\//g, '\\').toLowerCase()
}

/**
 * Which document a task came from.
 *
 * - `excel` / `note`: the absolute path before `#` in `source.ref` (so two rows
 *   of the same workbook share one document);
 * - `web`: the list URL before `#`, query string dropped (so two items of one
 *   external list share one document);
 * - `chat` and anything else: the task id, so a manual card is only ever
 *   compared against cards from a real document.
 *
 * @param {object} task - the task.
 * @returns {string} `file:<path>` / `url:<base>` / `task:<id>`.
 */
export function documentKey(task) {
	const ref = typeof task?.source?.ref === 'string' ? task.source.ref.trim() : ''
	const type = typeof task?.source?.type === 'string' ? task.source.type : 'chat'
	if (ref.length > 0) {
		const hashIndex = ref.indexOf('#')
		const head = hashIndex >= 0 ? ref.slice(0, hashIndex) : ref
		if (type === 'excel' || type === 'note') {
			if (head.trim().length > 0) return `file:${normalizeReference(head)}`
		} else if (type === 'web') {
			const base = head.split('?')[0]
			if (base.trim().length > 0) return `url:${normalizeReference(base)}`
		}
	}
	return `task:${typeof task?.id === 'string' && task.id.length > 0 ? task.id : 'unknown'}`
}

/**
 * Normalize a title for comparison: project prefix, list numbering, case,
 * full/half-width forms, punctuation and whitespace are all removed.
 * @param {unknown} title - the task title.
 * @returns {string} the comparison key (may be empty).
 */
export function normalizeForDuplicate(title) {
	if (typeof title !== 'string') return ''
	let text = title.normalize('NFKC').toLowerCase()
	text = stripProjectPrefix(text)
	text = text.replace(LIST_NUMBERING, '')
	text = text.normalize('NFKC')
	return text.replace(/[\s\p{P}\p{S}]/gu, '')
}

/**
 * Bounded Levenshtein distance.
 *
 * Returns `max + 1` as soon as the distance is known to exceed `max`, so most
 * pairs cost one early row of the matrix.
 *
 * @param {string} left - first string.
 * @param {string} right - second string.
 * @param {number} [max] - the bound (default 2).
 * @returns {number} the distance, or `max + 1` when it is larger.
 */
export function boundedLevenshtein(left, right, max = SIMILAR_MAX_DISTANCE) {
	if (left === right) return 0
	const a = [...left]
	const b = [...right]
	if (Math.abs(a.length - b.length) > max) return max + 1
	const previous = Array.from({ length: b.length + 1 }, (_, index) => index)
	const current = new Array(b.length + 1)
	for (let row = 1; row <= a.length; row++) {
		current[0] = row
		let rowMin = current[0]
		for (let column = 1; column <= b.length; column++) {
			const substitution = previous[column - 1] + (a[row - 1] === b[column - 1] ? 0 : 1)
			const insertion = current[column - 1] + 1
			const deletion = previous[column] + 1
			const value = Math.min(substitution, insertion, deletion)
			current[column] = value
			if (value < rowMin) rowMin = value
		}
		if (rowMin > max) return max + 1
		for (let column = 0; column <= b.length; column++) previous[column] = current[column]
	}
	return Math.min(previous[b.length], max + 1)
}

/**
 * Whether a task takes part in the scan.
 * @param {object} task - the task.
 * @param {number} cutoffMs - oldest acceptable `done_at`.
 * @returns {boolean} true for open tasks and recently finished ones.
 */
function participates(task, cutoffMs) {
	if (isOpenTask(task)) return true
	if (task.status !== 'done') return false
	const doneMs = typeof task.done_at === 'string' ? Date.parse(task.done_at) : Number.NaN
	return Number.isFinite(doneMs) && doneMs >= cutoffMs
}

/**
 * Compact shape of one pair member.
 * @param {object} task - the task.
 * @returns {{id: string, title: string, source: string, projects: string[], status: string}} the member.
 */
function pairMember(task) {
	return {
		id: task.id,
		title: task.title,
		source: typeof task.source?.type === 'string' ? task.source.type : 'chat',
		projects: [...(task.projects ?? [])],
		status: task.status,
	}
}

/**
 * Find suspected duplicate pairs.
 *
 * @param {object} options - inputs.
 * @param {object[]} options.tasks - every task.
 * @param {number} [options.limit] - max reported pairs (default 50).
 * @param {number} [options.days] - recently-finished window in days (default 30).
 * @param {() => Date} [options.now] - injectable clock.
 * @returns {{pairs: object[], scanned: number}} the pairs (score desc) and how many tasks were compared.
 */
export function findDuplicatePairs(options = {}) {
	const tasks = Array.isArray(options.tasks) ? options.tasks : []
	const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : DUPLICATE_LIMIT_DEFAULT
	const days = Number.isFinite(Number(options.days)) && Number(options.days) >= 0 ? Number(options.days) : RECENT_DONE_DAYS
	const now = options.now ?? (() => new Date())
	const cutoffMs = now().getTime() - days * 86_400_000

	const candidates = tasks
		.filter((task) => participates(task, cutoffMs))
		.map((task) => ({ task, key: normalizeForDuplicate(task.title), doc: documentKey(task) }))
	const scanned = candidates.length
	if (scanned < 2) return { pairs: [], scanned }

	const pairs = []
	const compare = (left, right) => {
		// Two rows of the same file are different tasks, never duplicates.
		if (left.doc === right.doc) return
		const shared = (left.task.projects ?? []).some((id) => (right.task.projects ?? []).includes(id))
		if (!shared) return
		const a = left.task
		const b = right.task
		// One task per pair, deterministic order.
		const [first, second] = a.id <= b.id ? [left, right] : [right, left]
		const docs = { a: first.doc, b: second.doc }
		if (first.key.length > 0 && first.key === second.key) {
			pairs.push({ a: pairMember(first.task), b: pairMember(second.task), reason: 'cross-file-same-title', score: 1, docs })
			return
		}
		const longest = Math.max(first.key.length, second.key.length)
		if (longest < SIMILAR_MIN_LENGTH) return
		const distance = boundedLevenshtein(first.key, second.key)
		if (distance > SIMILAR_MAX_DISTANCE) return
		const score = Math.round((1 - distance / longest) * 1000) / 1000
		pairs.push({ a: pairMember(first.task), b: pairMember(second.task), reason: 'cross-file-similar', score, docs })
	}

	if (scanned > LARGE_BOARD) {
		// Large boards: compare only within a shared project bucket.
		const buckets = new Map()
		for (const entry of candidates) {
			for (const id of entry.task.projects ?? []) {
				if (!buckets.has(id)) buckets.set(id, [])
				buckets.get(id).push(entry)
			}
		}
		const seen = new Set()
		for (const bucket of buckets.values()) {
			for (let i = 0; i < bucket.length; i++) {
				for (let j = i + 1; j < bucket.length; j++) {
					const tag = bucket[i].task.id <= bucket[j].task.id ? `${bucket[i].task.id}|${bucket[j].task.id}` : `${bucket[j].task.id}|${bucket[i].task.id}`
					if (seen.has(tag)) continue
					seen.add(tag)
					compare(bucket[i], bucket[j])
				}
			}
		}
	} else {
		for (let i = 0; i < candidates.length; i++) {
			for (let j = i + 1; j < candidates.length; j++) compare(candidates[i], candidates[j])
		}
	}

	pairs.sort((x, y) => (
		y.score === x.score ? x.a.title.localeCompare(y.a.title) : y.score - x.score
	))
	const seen = new Set()
	const unique = []
	for (const pair of pairs) {
		const tag = `${pair.a.id}|${pair.b.id}`
		if (seen.has(tag)) continue
		seen.add(tag)
		unique.push(pair)
		if (unique.length >= limit) break
	}
	return { pairs: unique, scanned }
}

/**
 * Timestamp of the scan, for the API payload.
 * @param {() => Date} [now] - clock.
 * @returns {string} local ISO.
 */
export function scanStamp(now = () => new Date()) {
	return toLocalIso(now())
}
