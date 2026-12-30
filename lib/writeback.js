/**
 * Phase 3 writeback: mirror a finished task back into the two markdown sources.
 *
 * Two targets, both located by stable identity rather than by line number:
 * 1. the task-notes directory — flip `status: open` → `done`, set/refresh
 *    `completedDate: YYYY-MM-DD` and `dateModified`. Only those three lines are
 *    touched; field order, indentation, CRLF and a BOM survive byte-for-byte.
 * 2. the daily checklist — flip `- [ ]` → `- [x]` on the one line whose text
 *    hashes to the task's `external_key` suffix (line numbers drift, text does
 *    not). Every other byte of the file is preserved.
 *
 * Rules (INGEST §4, IMPL phase 3):
 * - `unverified` (finished without evidence) is NOT written: the file still
 *   counts it as unfinished;
 * - a write happens only when the content actually changes, so repeated
 *   `task_done` calls never jitter the file's mtime;
 * - every write first copies the file next to itself as `<file>.bak` (exactly
 *   one backup, overwritten each time), then writes `<file>.tmp` and copies it
 *   over the target (Windows `rename` over an existing file is not atomic
 *   enough — same reasoning as `lib/store.js`);
 * - `writeBackTask()` never throws: `task_done` must not fail because a note
 *   lives on a disconnected NAS. Failures come back as `{written:false, error}`
 *   and are logged as a warning by the caller-supplied logger.
 */

import { copyFile, readFile, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

import { SOURCE_ROOT, shortHash } from './collect.js'

/** BOM bytes kept in front of a rewritten file when the original had one. */
const BOM_BUFFER = Buffer.from([0xef, 0xbb, 0xbf])

/** Backup suffix used by both writeback targets. */
export const BACKUP_SUFFIX = '.bak'

/** Checkbox line of the daily checklist (`- [ ] ...` / `- [x] ...`). */
const DAILY_CHECKBOX = /^([\t ]*)[-*]\s*\[([ xX])\]\s*(.*)$/

/** A TaskNotes source reference, e.g. `TaskNotes\Tasks\a100 xxx.md`. */
const TASKNOTE_REF = /(^|[\\/])TaskNotes[\\/]Tasks[\\/][^#]+\.md$/i

/** The rolling daily checklist reference, e.g. `halo\计划\当日任务.md#L34`. */
const DAILY_REF = /(^|[\\/])当日任务\.md(#L\d+)?$/

/** Frontmatter key line (`key: value`). */
const KEY_LINE = /^([A-Za-z0-9_.-]+)\s*:(.*)$/

/**
 * Local `YYYY-MM-DD`.
 * @param {Date} date - the instant.
 * @returns {string} the date stamp.
 */
export function dateStamp(date) {
	const pad = (value) => String(value).padStart(2, '0')
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * Offset-qualified ISO timestamp with milliseconds, matching the shape
 * TaskNotes already stores (`2026-10-29T20:17:52.423+08:00`).
 * @param {Date} date - the instant.
 * @returns {string} the timestamp.
 */
export function isoWithMs(date) {
	const pad = (value, width = 2) => String(value).padStart(width, '0')
	const offset = -date.getTimezoneOffset()
	const sign = offset >= 0 ? '+' : '-'
	const abs = Math.abs(offset)
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
		+ `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
		+ `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/**
 * Split text into lines that remember their exact line ending, so a rewrite can
 * reproduce the original bytes for every untouched line.
 * @param {string} text - file content (BOM already removed).
 * @returns {Array<{raw: string, eol: string}>} the lines.
 */
export function splitTextLines(text) {
	const lines = []
	let start = 0
	for (let index = 0; index < text.length; index++) {
		if (text[index] !== '\n') continue
		const contentEnd = index > start && text[index - 1] === '\r' ? index - 1 : index
		lines.push({ raw: text.slice(start, contentEnd), eol: text.slice(contentEnd, index + 1) })
		start = index + 1
	}
	if (start < text.length) lines.push({ raw: text.slice(start), eol: '' })
	return lines
}

/**
 * Join lines back into text.
 * @param {Array<{raw: string, eol: string}>} lines - the lines.
 * @returns {string} the text.
 */
export function joinTextLines(lines) {
	return lines.map((line) => line.raw + line.eol).join('')
}

/**
 * The dominant line ending of a text.
 * @param {string} text - file content.
 * @returns {'\r\n'|'\n'} the ending.
 */
export function detectEol(text) {
	return text.includes('\r\n') ? '\r\n' : '\n'
}

/** Value part of one frontmatter line. @param {string} raw - the line. @returns {string|null} */
function keyValue(raw) {
	const match = KEY_LINE.exec(raw)
	return match === null ? null : match[2].trim()
}

/**
 * Plan the TaskNotes rewrite of one file's text.
 *
 * @param {string} text - file content without the BOM.
 * @param {{date: string, modified: string}} options - date stamp and `dateModified` value.
 * @returns {{needsWrite: boolean, text: string, reason?: string, changed?: string[]}} the plan.
 */
export function planTaskNoteDone(text, options) {
	const lines = splitTextLines(text)
	const eol = detectEol(text)
	if (lines.length === 0 || lines[0].raw.trim() !== '---') {
		return { needsWrite: false, text, reason: 'no-frontmatter' }
	}
	let end = -1
	for (let index = 1; index < lines.length; index++) {
		if (lines[index].raw.trim() === '---') {
			end = index
			break
		}
	}
	if (end === -1) return { needsWrite: false, text, reason: 'no-frontmatter' }

	const indexOf = new Map()
	for (let index = 1; index < end; index++) {
		const match = KEY_LINE.exec(lines[index].raw)
		if (match !== null && !indexOf.has(match[1])) indexOf.set(match[1], index)
	}
	const statusIndex = indexOf.get('status') ?? -1
	const completedIndex = indexOf.get('completedDate') ?? -1
	const modifiedIndex = indexOf.get('dateModified') ?? -1

	const statusDone = statusIndex !== -1 && keyValue(lines[statusIndex].raw) === 'done'
	const completedMatches = completedIndex !== -1 && keyValue(lines[completedIndex].raw) === options.date
	if (statusDone && completedMatches) return { needsWrite: false, text, reason: 'unchanged' }

	const changed = []
	const out = lines.map((line) => ({ ...line }))
	// `status: done` — replace in place, or insert right after the opening `---`.
	if (statusIndex !== -1) {
		const raw = out[statusIndex].raw
		const at = raw.indexOf(':')
		const replacement = `${raw.slice(0, at + 1)} done`
		if (replacement !== raw) {
			out[statusIndex].raw = replacement
			changed.push('status')
		}
	} else {
		out.splice(1, 0, { raw: 'status: done', eol: out[0].eol || eol })
		changed.push('status')
	}
	// Recompute indices because an insert may have shifted them. The search is
	// bounded to the frontmatter block so a body line can never be edited.
	const locate = (key) => {
		let limit = out.length
		for (let index = 1; index < out.length; index++) {
			if (out[index].raw.trim() === '---') {
				limit = index
				break
			}
		}
		for (let index = 1; index < limit; index++) {
			const match = KEY_LINE.exec(out[index].raw)
			if (match !== null && match[1] === key) return index
		}
		return -1
	}
	const statusAt = locate('status')
	// `completedDate: YYYY-MM-DD` — replace in place, or insert after status.
	const completedAt = locate('completedDate')
	if (completedAt !== -1) {
		const raw = out[completedAt].raw
		const at = raw.indexOf(':')
		const replacement = `${raw.slice(0, at + 1)} ${options.date}`
		if (replacement !== raw) {
			out[completedAt].raw = replacement
			changed.push('completedDate')
		}
	} else {
		const anchor = statusAt !== -1 ? statusAt : out.length - 1
		out.splice(anchor + 1, 0, { raw: `completedDate: ${options.date}`, eol: out[anchor].eol || eol })
		changed.push('completedDate')
	}
	// `dateModified` — refreshed only when something else changed above.
	const modifiedAt = locate('dateModified')
	if (modifiedAt !== -1) {
		const raw = out[modifiedAt].raw
		const at = raw.indexOf(':')
		const replacement = `${raw.slice(0, at + 1)} ${options.modified}`
		if (replacement !== raw) {
			out[modifiedAt].raw = replacement
			changed.push('dateModified')
		}
	} else {
		const anchor = locate('completedDate')
		out.splice((anchor === -1 ? 1 : anchor) + 1, 0, { raw: `dateModified: ${options.modified}`, eol: out[anchor === -1 ? 0 : anchor].eol || eol })
		changed.push('dateModified')
	}
	const next = joinTextLines(out)
	return { needsWrite: next !== text, text: next, changed }
}

/**
 * Find the daily-checklist line whose item text hashes to `hash`.
 *
 * @param {string} text - file content without the BOM.
 * @param {string} hash - 8-hex-character text hash from the task's `external_key`.
 * @returns {{index: number, line: number, checked: boolean, bracketAt: number, itemText: string}|null} the match.
 */
export function findDailyLine(text, hash) {
	if (typeof hash !== 'string' || hash.length === 0) return null
	const lines = splitTextLines(text)
	for (let index = 0; index < lines.length; index++) {
		const match = DAILY_CHECKBOX.exec(lines[index].raw)
		if (match === null) continue
		const itemText = match[3].trim()
		if (shortHash(itemText) !== hash) continue
		const bracketAt = lines[index].raw.indexOf('[', match[1].length)
		const checked = match[2].toLowerCase() === 'x'
		return { index, line: index + 1, checked, bracketAt, itemText }
	}
	return null
}

/**
 * Plan the daily-checklist rewrite for one line.
 *
 * @param {string} text - file content without the BOM.
 * @param {string} hash - text hash identifying the line.
 * @returns {{needsWrite: boolean, text: string, reason?: string, line?: number}} the plan.
 */
export function planDailyCheck(text, hash) {
	const found = findDailyLine(text, hash)
	if (found === null) return { needsWrite: false, text, reason: 'line-not-found' }
	if (found.checked) return { needsWrite: false, text, reason: 'already-checked', line: found.line }
	const lines = splitTextLines(text)
	const raw = lines[found.index].raw
	const bracketAt = raw.indexOf('[', found.bracketAt)
	if (bracketAt === -1 || raw.slice(bracketAt, bracketAt + 3) !== '[ ]') {
		return { needsWrite: false, text, reason: 'unexpected-checkbox', line: found.line }
	}
	lines[found.index].raw = `${raw.slice(0, bracketAt)}[x]${raw.slice(bracketAt + 3)}`
	return { needsWrite: true, text: joinTextLines(lines), line: found.line }
}

/**
 * Read a file and split off a UTF-8 BOM.
 * @param {string} file - absolute path.
 * @returns {Promise<{text: string, hasBom: boolean}>} content without the BOM.
 */
async function readText(file) {
	const buffer = await readFile(file)
	const hasBom = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
	return { text: buffer.subarray(hasBom ? 3 : 0).toString('utf8'), hasBom }
}

/**
 * Write a file atomically with a single rolling `.bak` backup.
 * @param {string} file - absolute path.
 * @param {string} text - new content without the BOM.
 * @param {boolean} hasBom - whether to restore the BOM.
 * @returns {Promise<void>}
 */
async function writeAtomicWithBackup(file, text, hasBom) {
	const body = Buffer.concat([hasBom ? BOM_BUFFER : Buffer.alloc(0), Buffer.from(text, 'utf8')])
	// The backup is the LAST content that was on disk, kept next to the file.
	await copyFile(file, `${file}${BACKUP_SUFFIX}`)
	const tmp = `${file}.tmp`
	await writeFile(tmp, body)
	try {
		await copyFile(tmp, file)
	} catch (error) {
		await unlink(tmp).catch(() => {})
		throw error
	}
	await unlink(tmp).catch(() => {})
}

/**
 * Resolve one writeback target from a task.
 *
 * @param {object} task - a completed task.
 * @param {{root?: string}} [options] - root used for relative references.
 * @returns {{kind: 'tasknote'|'daily', file: string, reference: string, hash?: string, line?: number}|null} the target.
 */
export function writebackTargetOf(task, options = {}) {
	if (task === null || task === undefined || typeof task !== 'object') return null
	const source = task.source
	if (source === null || source === undefined || source.type !== 'note') return null
	const ref = typeof source.ref === 'string' ? source.ref.trim() : ''
	if (ref.length === 0) return null
	const root = options.root ?? SOURCE_ROOT
	const normalized = ref.replace(/\//g, '\\')
	const absolute = path.isAbsolute(ref) ? ref : path.join(root, ref)

	if (TASKNOTE_REF.test(normalized)) {
		return { kind: 'tasknote', file: absolute, reference: ref }
	}
	if (DAILY_REF.test(normalized)) {
		const file = absolute.split('#')[0]
		const keyParts = typeof task.external_key === 'string' ? task.external_key.split('#') : []
		const hash = keyParts.length > 1 ? keyParts[keyParts.length - 1] : undefined
		const lineMatch = /#L(\d+)$/.exec(normalized)
		return {
			kind: 'daily',
			file,
			reference: ref,
			hash: hash === undefined ? undefined : hash,
			line: lineMatch === null ? undefined : Number(lineMatch[1]),
		}
	}
	return null
}

/**
 * Write `status: done` + `completedDate` + `dateModified` into one TaskNotes file.
 *
 * @param {{file: string, date?: string, now?: () => Date}} options - target file and completion date.
 * @returns {Promise<{written: boolean, file: string, reason?: string, changed?: string[]}>} the outcome.
 */
export async function markTaskNoteDone(options) {
	const file = options.file
	const now = options.now ?? (() => new Date())
	const date = options.date ?? dateStamp(now())
	const exists = await stat(file).then(() => true, () => false)
	if (!exists) return { written: false, file, reason: 'missing-file' }
	const { text, hasBom } = await readText(file)
	const plan = planTaskNoteDone(text, { date, modified: isoWithMs(now()) })
	if (!plan.needsWrite) return { written: false, file, reason: plan.reason ?? 'unchanged' }
	await writeAtomicWithBackup(file, plan.text, hasBom)
	return { written: true, file, changed: plan.changed ?? [] }
}

/**
 * Flip one daily-checklist checkbox from `- [ ]` to `- [x]`.
 *
 * @param {{file: string, hash?: string, externalKey?: string, line?: number, now?: () => Date}} options - target file and locator.
 * @returns {Promise<{written: boolean, file: string, reason?: string, line?: number}>} the outcome.
 */
export async function tickDailyCheckbox(options) {
	const file = options.file
	const now = options.now ?? (() => new Date())
	const exists = await stat(file).then(() => true, () => false)
	if (!exists) return { written: false, file, reason: 'missing-file' }
	const key = options.externalKey ?? ''
	const fromKey = key.includes('#') ? key.slice(key.lastIndexOf('#') + 1) : ''
	let hash = options.hash ?? (fromKey.length > 0 ? fromKey : '')
	const { text, hasBom } = await readText(file)
	if (hash.length === 0 && typeof options.line === 'number') {
		// Legacy task without a hash: recover it from the recorded line, then the
		// normal hash search still decides whether that line is the right one.
		const lines = splitTextLines(text)
		const line = lines[options.line - 1]
		const match = line === undefined ? null : DAILY_CHECKBOX.exec(line.raw)
		if (match !== null) hash = shortHash(match[3].trim())
	}
	if (hash.length === 0) return { written: false, file, reason: 'no-hash' }
	const plan = planDailyCheck(text, hash)
	if (!plan.needsWrite) return { written: false, file, reason: plan.reason ?? 'unchanged', line: plan.line }
	await writeAtomicWithBackup(file, plan.text, hasBom)
	return { written: true, file, line: plan.line }
}

/**
 * Mirror one finished task back into its source file. Never throws.
 *
 * @param {object} task - the completed task (a deep copy is fine).
 * @param {{logger?: object, root?: string, date?: string, now?: () => Date}} [options] - logging and test hooks.
 * @returns {Promise<{written: boolean, kind?: string, file?: string, reason?: string, error?: string}>} the outcome.
 */
export async function writeBackTask(task, options = {}) {
	const logger = options.logger ?? console
	try {
		// Unverified work stays unfinished in the markdown source on purpose.
		if (task?.status !== 'done') return { written: false, reason: 'not-done' }
		const target = writebackTargetOf(task, options)
		if (target === null) return { written: false, reason: 'unsupported-source' }
		const outcome = target.kind === 'tasknote'
			? await markTaskNoteDone({ file: target.file, date: options.date, now: options.now })
			: await tickDailyCheckbox({ file: target.file, hash: target.hash, line: target.line, now: options.now })
		if (outcome.written) {
			logger?.info?.(`task-hub: 回写 ${task.id} → ${target.kind === 'tasknote' ? 'TaskNotes' : '当日任务'} ${outcome.file}`)
		} else if (outcome.reason !== 'unchanged' && outcome.reason !== 'already-checked' && outcome.reason !== 'not-found') {
			logger?.warn?.(`task-hub: 回写跳过 ${task.id}（${target.file}）：${outcome.reason ?? 'unknown'}`)
		}
		return { ...outcome, kind: target.kind }
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		logger?.warn?.(`task-hub: 回写失败 ${task?.id ?? '?'}：${message}`)
		return { written: false, error: message }
	}
}
