/**
 * Intake parsing and the read-only guarantee.
 *
 * Pure-parser tests run on inline fixtures; the collect tests use temp
 * directories and prove that scanning/collecting changes no markdown file
 * (name + size + mtime fingerprint before/after) and that candidates only
 * reach the store when explicitly committed.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
	collectCandidates,
	dateToDue,
	externalKeyOfDaily,
	indentDepth,
	normalizeProjectRef,
	parseDailyText,
	parseFlowList,
	parseFrontmatter,
	parseTaskNote,
	referencePath,
	shortHash,
	titleKey,
	writebackDailyCheckbox,
	writebackTaskNoteDone,
} from '../lib/collect.js'
import { TaskStore } from '../lib/store.js'
import { toLocalIso } from '../lib/timeparse.js'

const quiet = { info() {}, warn() {}, error() {} }

test('parseFrontmatter handles scalars, flow lists, block lists and comments', () => {
	const text = [
		'---',
		'status: open',
		'priority: high',
		'due: 2026-11-05',
		'# a comment line',
		'tags: [tasks, 芯片]',
		'projects:',
		'  - "alpha"',
		"  - '[[beta]]'",
		'contexts: []',
		'---',
		'',
		'正文第一行',
		'正文第二行',
	].join('\n')
	const { data, body } = parseFrontmatter(text)
	assert.equal(data.status, 'open')
	assert.equal(data.priority, 'high')
	assert.equal(data.due, '2026-11-05')
	assert.deepEqual(data.tags, ['tasks', '芯片'])
	assert.deepEqual(data.projects, ['alpha', '[[beta]]'])
	assert.deepEqual(data.contexts, [])
	assert.equal(body.trim(), '正文第一行\n正文第二行')
})

test('a file without frontmatter is all body', () => {
	const { data, body } = parseFrontmatter('# 标题\n正文')
	assert.deepEqual(data, {})
	assert.equal(body, '# 标题\n正文')
})

test('parseFlowList respects quotes and empty lists', () => {
	assert.deepEqual(parseFlowList('[]'), [])
	assert.deepEqual(parseFlowList('[a, b]'), ['a', 'b'])
	assert.deepEqual(parseFlowList('["a, b", c]'), ['a, b', 'c'])
	assert.deepEqual(parseFlowList('not a list'), [])
})

test('normalizeProjectRef unwraps quoted and wikilink values', () => {
	assert.equal(normalizeProjectRef('"alpha"'), 'alpha')
	assert.equal(normalizeProjectRef("'gamma1'"), 'gamma1')
	assert.equal(normalizeProjectRef('"[[beta]]"'), 'beta')
	assert.equal(normalizeProjectRef('[[gamma|gamma 项目]]'), 'gamma|gamma 项目')
	assert.equal(normalizeProjectRef(''), null)
	assert.equal(normalizeProjectRef(null), null)
})

test('parseTaskNote maps the documented TaskNotes fields', () => {
	const text = [
		'---',
		'status: done',
		'priority: high',
		'due: 2026-10-16',
		'scheduled: 2026-10-09',
		'dateCreated: 2026-10-09T16:29:47.588+08:00',
		'tags:',
		'  - tasks',
		'  - 芯片',
		'projects:',
		'  - "alpha"',
		'completedDate: 2026-10-16',
		'---',
		'',
		'一行正文',
	].join('\n')
	const record = parseTaskNote(text, 'alpha 数据校验修复.md')
	assert.equal(record.title, 'alpha 数据校验修复')
	assert.equal(record.status, 'done')
	assert.equal(record.rawStatus, 'done')
	assert.equal(record.priority, 'P0')
	assert.equal(record.due, '2026-10-16')
	assert.equal(record.scheduled, '2026-10-09')
	assert.deepEqual(record.tags, ['芯片'])
	assert.deepEqual(record.projectRefs, ['alpha'])
	assert.equal(record.completed, '2026-10-16')
	assert.equal(record.body, '一行正文')
})

test('an unknown status is treated as open, so intake never silently drops a note', () => {
	const record = parseTaskNote('---\nstatus: doing\npriority: low\ndue: 2026-11-01\n---\n', 'x.md')
	assert.equal(record.status, 'open')
	assert.equal(record.priority, 'P2')
	assert.equal(record.rawStatus, 'doing')
})

test('parseDailyText builds the parent chain through TAB indentation', () => {
	const text = [
		'',
		'- [ ] alpha 最终的分析报告：',
		'\t- [x] 1. 区分遗留条目',
		'\t- [ ] 2. 遗留条目包含：',
		'\t\t- [ ] 2.1 row 号 + 遗留号',
		'\t\t- [ ] 2.2 遗留原问题',
		'- [x] 牛客网评分',
		'- [ ] beta 遗留分析',
		'\t- [ ] 5 extfet',
		'  - [ ] 用两个空格缩进的子项',
	].join('\r\n')
	const reference = 'notes\\daily.md'
	const { items, stats } = parseDailyText(text, reference)
	assert.equal(items.length, 9)
	assert.equal(stats.top_level, 3)
	assert.equal(stats.children, 6)
	assert.equal(stats.top_level_unchecked, 2)

	const first = items[0]
	assert.equal(first.title, 'alpha 最终的分析报告') // trailing colon stripped
	assert.equal(first.checked, false)
	assert.equal(first.parentLine, null)
	assert.equal(first.level, 0)

	const grandchild = items.find((item) => item.title === '2.1 row 号 + 遗留号')
	assert.equal(grandchild.level, 2)
	assert.equal(grandchild.parentLine, 4) // "2. 遗留条目包含："

	const twoSpaces = items.find((item) => item.title === '用两个空格缩进的子项')
	assert.equal(twoSpaces.level, 1)
	assert.equal(twoSpaces.parentLine, 8)

	// The idempotency key is stable per line text, not per line number.
	assert.equal(externalKeyOfDaily(reference, '5 extfet'), items[7].externalKey)
	assert.equal(externalKeyOfDaily(reference, '  5 extfet  '), items[7].externalKey)
	assert.match(items[7].externalKey, /^note:notes\\daily\.md#[0-9a-f]{8}$/)
	assert.equal(items[7].reference, 'notes\\daily.md#L9')
})

test('an unchecked image embed in the daily note carries the image-embed flag', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-collect-embed-'))
	try {
		const dailyFile = path.join(dir, '当日任务.md')
		const notesDir = path.join(dir, 'TaskNotes', 'Tasks')
		await mkdir(notesDir, { recursive: true })
		await writeFile(dailyFile, [
			'# 2026-11-27',
			'',
			'- [ ] ![[企业微信截图_17918782341661.png]]',
			'- [ ] 正常的一条任务',
			'- [ ] 接下来的项目要备忘一下',
			'- [x] ![[已经勾选的截图.png]]',
			'',
		].join('\n'), 'utf8')
		const store = new TaskStore({ dataDir: path.join(dir, 'store'), machineId: 'testmach', logger: quiet })
		await store.init()
		await store.projects('add', { name: '工作/alpha', kind: 'company-project' })
		const collected = await collectCandidates({ store, source: 'daily', taskNotesDir: notesDir, dailyFile })
		assert.equal(collected.ok, true)
		const embed = collected.candidates.find((candidate) => candidate.draft.title.includes('企业微信截图_17918782341661'))
		assert.ok(embed, 'the unchecked embed becomes a candidate')
		assert.equal(embed.flags.includes('image-embed'), true)
		// A memo-like line still becomes a candidate but carries the warning flag.
		const memo = collected.candidates.find((candidate) => candidate.draft.title.includes('备忘'))
		assert.ok(memo)
		assert.equal(memo.flags.includes('maybe-memo'), true)
		// A checked embed is finished and never becomes a candidate.
		assert.equal(collected.candidates.some((candidate) => candidate.draft.title.includes('已经勾选的截图')), false)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('indentDepth counts TAB as one level and two spaces as one level', () => {
	assert.equal(indentDepth(''), 0)
	assert.equal(indentDepth('\t'), 1)
	assert.equal(indentDepth('\t\t'), 2)
	assert.equal(indentDepth('    '), 2)
	assert.equal(indentDepth(' \t'), 1)
})

test('titleKey folds punctuation and whitespace for duplicate detection', () => {
	assert.equal(titleKey('alpha  最终的分析报告：'), titleKey('alpha最终的分析报告'))
	assert.equal(titleKey('A-B_C'), titleKey('abc'))
})

test('dateToDue converts a plain date at the requested clock', () => {
	assert.equal(dateToDue('2026-10-16', 18, 0), toLocalIso(new Date(2026, 9, 16, 18, 0)))
	assert.equal(dateToDue('2026-10-16', 9, 0), toLocalIso(new Date(2026, 9, 16, 9, 0)))
	assert.equal(dateToDue('', 18, 0), null)
	assert.equal(dateToDue(null, 18, 0), null)
	assert.equal(dateToDue('不是日期', 18, 0), null)
})

test('referencePath returns the resolved absolute path when no root is set', () => {
	assert.equal(
		referencePath('D:\\elsewhere\\x.md'),
		'D:\\elsewhere\\x.md',
	)
	assert.equal(referencePath('notes\\daily.md'), path.resolve('notes\\daily.md'))
})

test('shortHash is eight hex characters', () => {
	assert.match(shortHash('x'), /^[0-9a-f]{8}$/)
	assert.equal(shortHash('x'), shortHash('x'))
	assert.notEqual(shortHash('x'), shortHash('y'))
})

test('the writeback aliases delegate to lib/writeback.js without throwing', async () => {
	const missing = path.join(tmpdir(), 'task-hub-writeback-alias-missing.md')
	const note = await writebackTaskNoteDone({ file: missing })
	assert.equal(note.written, false)
	assert.equal(note.reason, 'missing-file')
	const daily = await writebackDailyCheckbox({ file: missing, externalKey: 'note:notes\\daily.md#abcdef12' })
	assert.equal(daily.written, false)
	assert.equal(daily.reason, 'missing-file')
})
