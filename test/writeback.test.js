/**
 * Phase 3 writeback, asserted at the byte level.
 *
 * Three TaskNotes shapes (normal open→done, no frontmatter, open without
 * completedDate/dateModified) and one daily checklist, all built under
 * `os.tmpdir()`. Every test proves that ONLY the intended lines changed: CRLF,
 * BOM, indentation and the body must survive, a single `.bak` keeps the previous
 * bytes, and a second call writes nothing at all.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
	BACKUP_SUFFIX,
	dateStamp,
	findDailyLine,
	isoWithMs,
	markTaskNoteDone,
	planDailyCheck,
	planTaskNoteDone,
	splitTextLines,
	tickDailyCheckbox,
	writeBackTask,
	writebackTargetOf,
} from '../lib/writeback.js'
import { shortHash } from '../lib/collect.js'
import { TaskStore } from '../lib/store.js'

const quiet = { info() {}, warn() {}, error() {} }
const NOW = () => new Date(2026, 10, 27, 14, 30, 5, 123) // Friday 2026-11-27 14:30:05.123
const BOM = Buffer.from([0xef, 0xbb, 0xbf])

/** @param {string} name - fixture name. @returns {Promise<{dir: string, file: string}>} */
async function fixture(name) {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-wb-'))
	return { dir, file: path.join(dir, name) }
}

/** Write a fixture with CRLF and an optional BOM. @param {string} file - target. @param {string[]} lines - lines. @param {{bom?: boolean}} [options] - envelope. @returns {Promise<Buffer>} */
async function writeFixture(file, lines, options = {}) {
	const body = Buffer.from(lines.join('\r\n'), 'utf8')
	const bytes = options.bom === true ? Buffer.concat([BOM, body]) : body
	await writeFile(file, bytes)
	return bytes
}

/** Read a file, splitting off a BOM. @param {string} file - path. @returns {Promise<{text: string, hasBom: boolean, bytes: Buffer}>} */
async function readFixture(file) {
	const bytes = await readFile(file)
	const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
	return { text: bytes.subarray(hasBom ? 3 : 0).toString('utf8'), hasBom, bytes }
}

const TASKNOTE = [
	'---',
	'status: open',
	'priority: normal',
	'due: 2026-11-05',
	'scheduled: 2026-10-29',
	'dateCreated: 2026-10-29T20:17:52.423+08:00',
	'dateModified: 2026-10-29T20:17:52.423+08:00',
	'tags:',
	'  - tasks',
	'projects:',
	'  - "alpha"',
	'completedDate: 2026-11-20',
	'---',
	'',
	'正文第一行',
	'正文第二行',
]

test('planTaskNoteDone flips exactly status/completedDate/dateModified', () => {
	const plan = planTaskNoteDone(TASKNOTE.join('\r\n'), { date: '2026-11-27', modified: '2026-11-27T14:30:05.123+08:00' })
	assert.equal(plan.needsWrite, true)
	assert.deepEqual(plan.changed, ['status', 'completedDate', 'dateModified'])
	const before = TASKNOTE.join('\r\n').split('\r\n')
	const after = plan.text.split('\r\n')
	assert.equal(after.length, before.length)
	for (let index = 0; index < before.length; index++) {
		if (['status: open', 'completedDate: 2026-11-20', 'dateModified: 2026-10-29T20:17:52.423+08:00'].includes(before[index])) continue
		assert.equal(after[index], before[index], `line ${index + 1} must be untouched`)
	}
	assert.equal(after[1], 'status: done')
	assert.equal(after[11], 'completedDate: 2026-11-27')
	assert.equal(after[6], 'dateModified: 2026-11-27T14:30:05.123+08:00')
	// CRLF survived.
	assert.equal(plan.text.includes('\n') && !/[^\r]\n/.test(plan.text), true)
})

test('planTaskNoteDone inserts completedDate and dateModified after status when absent', () => {
	const lines = ['---', 'status: open', 'priority: normal', 'tags:', '  - tasks', '---', '', '正文']
	const plan = planTaskNoteDone(lines.join('\n'), { date: '2026-11-27', modified: '2026-11-27T14:30:05.123+08:00' })
	assert.equal(plan.needsWrite, true)
	const after = plan.text.split('\n')
	assert.deepEqual(after.slice(0, 7), [
		'---',
		'status: done',
		'completedDate: 2026-11-27',
		'dateModified: 2026-11-27T14:30:05.123+08:00',
		'priority: normal',
		'tags:',
		'  - tasks',
	])
	assert.equal(after[7], '---')
	assert.equal(after[9], '正文')
})

test('planTaskNoteDone is a no-op when the note is already done for that date', () => {
	const lines = ['---', 'status: done', 'completedDate: 2026-11-27', 'dateModified: 2026-11-27T09:00:00.000+08:00', '---', '']
	const plan = planTaskNoteDone(lines.join('\r\n'), { date: '2026-11-27', modified: '2026-11-27T14:30:05.123+08:00' })
	assert.equal(plan.needsWrite, false)
	assert.equal(plan.reason, 'unchanged')
})

test('markTaskNoteDone rewrites a CRLF+BOM file byte-safely and keeps one .bak', async () => {
	const { dir, file } = await fixture('alpha 长标题任务.md')
	const original = await writeFixture(file, TASKNOTE, { bom: true })

	const result = await markTaskNoteDone({ file, date: '2026-11-27', now: NOW })
	assert.equal(result.written, true)
	assert.deepEqual(result.changed, ['status', 'completedDate', 'dateModified'])

	const after = await readFixture(file)
	assert.equal(after.hasBom, true, 'the BOM survives')
	assert.ok(after.text.startsWith('---\r\nstatus: done\r\n'))
	assert.equal(after.text.includes('[^\r]\n'), false)
	assert.equal(after.text.includes('正文第一行'), true)
	// Only the three intended lines differ from the original bytes.
	const beforeLines = splitTextLines(original.subarray(3).toString('utf8'))
	const afterLines = splitTextLines(after.text)
	assert.equal(afterLines.length, beforeLines.length)
	const changed = afterLines.filter((line, index) => line.raw !== beforeLines[index].raw).map((line) => line.raw)
	assert.deepEqual(changed, [
		'status: done',
		'dateModified: 2026-11-27T14:30:05.123+08:00',
		'completedDate: 2026-11-27',
	])
	// Windows line endings are CRLF everywhere and no line was added or removed.
	assert.equal(after.text.split('\r\n').length, beforeLines.length)

	const backup = await readFile(`${file}${BACKUP_SUFFIX}`)
	assert.deepEqual(backup, original, 'the .bak holds the exact previous bytes')
	assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), [])

	// Idempotent: a second completion writes nothing and does not touch mtime.
	const mtime = (await stat(file)).mtimeMs
	const second = await markTaskNoteDone({ file, date: '2026-11-27', now: NOW })
	assert.equal(second.written, false)
	assert.equal((await stat(file)).mtimeMs, mtime)
	const bytesAfterSecond = await readFile(file)
	assert.deepEqual(bytesAfterSecond, after.bytes)
	await rm(dir, { recursive: true, force: true })
})

test('markTaskNoteDone refuses a note without frontmatter or without a file', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-wb-'))
	const plain = path.join(dir, 'no-frontmatter.md')
	const original = await writeFixture(plain, ['# 标题', '正文', ''])

	const noFront = await markTaskNoteDone({ file: plain, date: '2026-11-27', now: NOW })
	assert.equal(noFront.written, false)
	assert.equal(noFront.reason, 'no-frontmatter')
	assert.deepEqual(await readFile(plain), original)
	assert.deepEqual((await readdir(dir)).filter((name) => name.includes('.bak')), [])

	const missing = await markTaskNoteDone({ file: path.join(dir, 'nope.md'), date: '2026-11-27', now: NOW })
	assert.equal(missing.written, false)
	assert.equal(missing.reason, 'missing-file')
	await rm(dir, { recursive: true, force: true })
})

const DAILY = [
	'',
	'- [ ] alpha 最终的分析报告：',
	'\t- [x] 1. 区分 buglist 条目',
	'\t- [ ] 2. buglist 条目包含：',
	'\t\t- [ ] 2.1 row 号 + buglist 号',
	'- [x] 牛客网评分',
	'- [ ] beta 遗留分析',
]

test('findDailyLine locates a line by text hash, not by line number', () => {
	const text = DAILY.join('\r\n')
	const target = '2.1 row 号 + buglist 号'
	const found = findDailyLine(text, shortHash(target))
	assert.notEqual(found, null)
	assert.equal(found.line, 5)
	assert.equal(found.checked, false)
	assert.equal(found.itemText, target)
	assert.equal(findDailyLine(text, 'deadbeef'), null)
})

test('tickDailyCheckbox flips only that one checkbox and preserves every other byte', async () => {
	const { dir, file } = await fixture('daily.md')
	const original = await writeFixture(file, DAILY)
	// The hash is computed from the RAW line text (collect keeps the trailing
	// colon), exactly as `externalKeyOfDaily` does at intake time.
	const rawText = 'alpha 最终的分析报告：'
	const hash = shortHash(rawText)

	const result = await tickDailyCheckbox({ file, externalKey: `note:notes\\当日任务.md#${hash}` })
	assert.equal(result.written, true)
	assert.equal(result.line, 2)

	const after = await readFixture(file)
	const expected = original.toString('utf8').replace('- [ ] alpha 最终的分析报告：', '- [x] alpha 最终的分析报告：')
	assert.equal(after.text, expected)
	assert.equal(after.text.includes('\n') && !/[^\r]\n/.test(after.text), true, 'CRLF preserved')
	assert.deepEqual(await readFile(`${file}${BACKUP_SUFFIX}`), original)
	assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), [])

	// Already ticked: no second write, no mtime jitter.
	const mtime = (await stat(file)).mtimeMs
	const second = await tickDailyCheckbox({ file, externalKey: `note:notes\\当日任务.md#${hash}` })
	assert.equal(second.written, false)
	assert.equal(second.reason, 'already-checked')
	assert.equal((await stat(file)).mtimeMs, mtime)

	const absent = await tickDailyCheckbox({ file, hash: 'deadbeef' })
	assert.equal(absent.written, false)
	assert.equal(absent.reason, 'line-not-found')
	await rm(dir, { recursive: true, force: true })
})

test('planDailyCheck never touches a checked line or a malformed hash', () => {
	const text = DAILY.join('\n')
	const checked = planDailyCheck(text, shortHash('1. 区分 buglist 条目'))
	assert.equal(checked.needsWrite, false)
	assert.equal(checked.reason, 'already-checked')
	const unknown = planDailyCheck(text, '0123abcd')
	assert.equal(unknown.needsWrite, false)
	assert.equal(unknown.reason, 'line-not-found')
})

test('writebackTargetOf recognizes both sources and ignores the rest', () => {
	const note = writebackTargetOf({ source: { type: 'note', ref: 'TaskNotes\\Tasks\\alpha x.md' }, external_key: 'note:TaskNotes\\Tasks\\alpha x.md' })
	assert.equal(note.kind, 'tasknote')
	assert.equal(path.basename(note.file), 'alpha x.md')

	const daily = writebackTargetOf({
		source: { type: 'note', ref: 'notes\\当日任务.md#L34' },
		external_key: 'note:notes\\当日任务.md#abcd1234',
	})
	assert.equal(daily.kind, 'daily')
	assert.equal(daily.hash, 'abcd1234')
	assert.equal(daily.line, 34)

	assert.equal(writebackTargetOf({ source: { type: 'chat', ref: '' } }), null)
	assert.equal(writebackTargetOf({ source: { type: 'web', ref: 'https://x' } }), null)
	assert.equal(writebackTargetOf({ source: { type: 'note', ref: 'Tasks\\sub\\附件.md' } }), null)
	assert.equal(writebackTargetOf({}), null)
})

test('writeBackTask mirrors a done note, skips unverified and unsupported sources', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-wb-root-'))
	const tasksDir = path.join(dir, 'TaskNotes', 'Tasks')
	await mkdir(tasksDir, { recursive: true })
	const file = path.join(tasksDir, 'gamma 出报告.md')
	await writeFixture(file, TASKNOTE, { bom: true })

	const base = {
		id: 't1',
		title: 'gamma 出报告',
		status: 'done',
		source: { type: 'note', ref: 'TaskNotes\\Tasks\\gamma 出报告.md' },
		external_key: 'note:TaskNotes\\Tasks\\gamma 出报告.md',
	}
	const mirrored = await writeBackTask(base, { root: dir, logger: quiet, date: '2026-11-27', now: NOW })
	assert.equal(mirrored.written, true)
	assert.equal(mirrored.kind, 'tasknote')

	const unverified = await writeBackTask({ ...base, status: 'unverified' }, { root: dir, logger: quiet, now: NOW })
	assert.equal(unverified.written, false)
	assert.equal(unverified.reason, 'not-done')

	const web = await writeBackTask({ ...base, source: { type: 'web', ref: 'https://x#1' } }, { root: dir, logger: quiet, now: NOW })
	assert.equal(web.written, false)
	assert.equal(web.reason, 'unsupported-source')

	// A missing file is reported, never thrown (task_done must not fail).
	const gone = await writeBackTask(
		{ ...base, source: { type: 'note', ref: 'TaskNotes\\Tasks\\不存在.md' } },
		{ root: dir, logger: quiet, now: NOW },
	)
	assert.equal(gone.written, false)
	assert.equal(gone.reason, 'missing-file')
	await rm(dir, { recursive: true, force: true })
})

test('writeBackTask ticks the daily checklist through the external_key hash', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-wb-root-'))
	await mkdir(path.join(dir, 'notes'), { recursive: true })
	const file = path.join(dir, 'notes', '当日任务.md')
	await writeFixture(file, DAILY)
	const title = 'beta 遗留分析'
	const task = {
		id: 't9',
		title,
		status: 'done',
		source: { type: 'note', ref: `notes\\当日任务.md#L7` },
		external_key: `note:notes\\当日任务.md#${shortHash(title)}`,
	}
	const outcome = await writeBackTask(task, { root: dir, logger: quiet, now: NOW })
	assert.equal(outcome.written, true)
	assert.equal(outcome.kind, 'daily')
	const after = await readFile(file, 'utf8')
	assert.equal(after.includes('- [x] beta 遗留分析'), true)
	await rm(dir, { recursive: true, force: true })
})

test('the store invokes the completion hook only for done tasks and swallows its failure', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-wb-store-'))
	const seen = []
	const store = new TaskStore({
		dataDir: dir,
		machineId: 'testmach',
		logger: quiet,
		now: NOW,
		onCompleted: async (task) => {
			seen.push(task.id)
			throw new Error('模拟源目录断连')
		},
	})
	await store.init()
	// No seed projects: add one so addTask has a default home.
	await store.projects('add', { name: '工作/alpha', kind: 'company-project' })
	const { task: first } = await store.addTask({ title: '无证据完成' })
	const unverified = await store.completeTask(first.id)
	assert.equal(unverified.task.status, 'unverified')
	assert.deepEqual(seen, [], 'unverified must not trigger writeback')

	const { task: second } = await store.addTask({ title: '有证据完成' })
	const done = await store.completeTask(second.id, '报告已交付')
	assert.equal(done.task.status, 'done')
	assert.deepEqual(seen, [second.id])
	await rm(dir, { recursive: true, force: true })
})

test('date helpers keep the expected shapes', () => {
	assert.match(dateStamp(new Date(2026, 0, 2)), /^2026-01-02$/)
	assert.match(isoWithMs(new Date(2026, 0, 2, 3, 4, 5, 6)), /^2026-01-02T03:04:05\.006[+-]\d{2}:\d{2}$/)
})
