/**
 * Cross-source duplicate detection: normalization, bounded edit distance, the
 * pair rules (same project + equal/near-equal title) and the API route.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

import { RECENT_DONE_DAYS, boundedLevenshtein, documentKey, findDuplicatePairs, normalizeForDuplicate } from '../lib/duplicates.js'
import { handleApiRequest } from '../lib/api.js'

const now = () => new Date(2026, 10, 27, 15, 0, 0)
const quiet = { info() {}, warn() {}, error() {} }

/** A task with sensible defaults. @param {object} overrides - fields. @returns {object} */
function task(overrides) {
	return {
		id: 't1',
		title: 'x',
		status: 'todo',
		projects: ['p1'],
		source: { type: 'chat', ref: 'panel' },
		created_at: '2026-11-01T10:00+08:00',
		done_at: null,
		due: null,
		...overrides,
	}
}

/** A minimal IncomingMessage. @param {{url?: string, method?: string}} options - request. @returns {Readable} */
function makeRequest(options = {}) {
	const request = new Readable({ read() {} })
	request.method = options.method ?? 'GET'
	request.url = options.url ?? '/'
	request.headers = { host: '127.0.0.1:51779', 'x-task-hub': '1', 'sec-fetch-site': 'same-origin' }
	request.socket = { remoteAddress: '127.0.0.1' }
	request.push(null)
	return request
}

/** A capturing ServerResponse. @returns {object} */
function makeResponse() {
	return {
		status: 0,
		chunks: [],
		writeHead(status) {
			this.status = status
		},
		end(chunk) {
			if (chunk !== undefined) this.chunks.push(Buffer.from(chunk))
		},
		json() {
			return JSON.parse(Buffer.concat(this.chunks).toString('utf8'))
		},
	}
}

test('titles normalize away project prefix, numbering, width and punctuation', () => {
	assert.equal(normalizeForDuplicate('a100 最终的分析报告'), '最终的分析报告')
	assert.equal(normalizeForDuplicate('1. 出 timing 报告：'), '出timing报告')
	assert.equal(normalizeForDuplicate('出　TIMING　报告'), '出timing报告')
	assert.equal(normalizeForDuplicate('７２４９ abc'), 'abc')
	assert.equal(normalizeForDuplicate('（最终分析）'), '最终分析')
	assert.equal(normalizeForDuplicate(''), '')
	assert.equal(normalizeForDuplicate(null), '')
})

test('the bounded edit distance stops past the limit', () => {
	assert.equal(boundedLevenshtein('abc', 'abc'), 0)
	assert.equal(boundedLevenshtein('abc', 'abd'), 1)
	assert.equal(boundedLevenshtein('abc', 'acb'), 2)
	assert.equal(boundedLevenshtein('abc', 'abcdef'), 3, 'max + 1 for a too-large distance')
	assert.equal(boundedLevenshtein('出timing报告', '出timing报表'), 1)
})

test('pairs need a shared project and an equal or near-equal title', () => {
	const tasks = [
		task({ id: 't1', title: 'a100 最终的分析报告' }),
		task({ id: 't2', title: '最终的分析报告' }),
		// same title, no shared project → not a pair
		task({ id: 't3', title: '最终的分析报告', projects: ['p9'] }),
		// similar (distance 1, length >= 8)
		task({ id: 't4', title: '出 timing 报告最终版' }),
		task({ id: 't5', title: '出 timing 报告最终本' }),
		// too short for "similar"
		task({ id: 't6', title: '报告 A' }),
		task({ id: 't7', title: '报告 B' }),
	]
	const found = findDuplicatePairs({ tasks, now })
	assert.equal(found.scanned, 7)
	const pairs = found.pairs.map((pair) => `${pair.a.id}|${pair.b.id}:${pair.reason}`)
	assert.deepEqual(pairs, ['t1|t2:cross-file-same-title', 't4|t5:cross-file-similar'])
	assert.equal(found.pairs[0].score, 1)
	assert.ok(found.pairs[1].score > 0.8 && found.pairs[1].score < 1)
	assert.deepEqual(found.pairs[0].a, {
		id: 't1',
		title: 'a100 最终的分析报告',
		source: 'chat',
		projects: ['p1'],
		status: 'todo',
	})
})

test('only open tasks and recent done tasks are compared', () => {
	const tasks = [
		task({ id: 't1', title: '老任务标题一二三四五六七八' }),
		task({ id: 't2', title: '老任务标题一二三四五六七八', status: 'done', done_at: '2026-09-01T10:00+08:00' }),
		task({ id: 't3', title: '老任务标题一二三四五六七八', status: 'done', done_at: '2026-11-10T10:00+08:00' }),
	]
	const found = findDuplicatePairs({ tasks, now })
	assert.equal(found.scanned, 2, 'the old done task is out of the window')
	assert.deepEqual(found.pairs.map((pair) => `${pair.a.id}|${pair.b.id}`), ['t1|t3'])
	assert.equal(RECENT_DONE_DAYS, 30)
})

test('pairs are sorted by score, reported once and capped by limit', () => {
	const tasks = []
	for (let index = 0; index < 4; index++) {
		tasks.push(task({ id: `a${index}`, title: '完全相同的标题内容' }))
	}
	tasks.push(task({ id: 'b1', title: '出 timing 报告最终版' }))
	tasks.push(task({ id: 'b2', title: '出 timing 报告最终本' }))
	const all = findDuplicatePairs({ tasks, now, limit: 100 })
	assert.equal(all.pairs.filter((pair) => pair.reason === 'cross-file-same-title').length, 6, '4 identical titles → 6 unique pairs')
	const seen = new Set()
	for (const pair of all.pairs) {
		const tag = `${pair.a.id}|${pair.b.id}`
		assert.equal(seen.has(tag), false, 'a pair never repeats')
		seen.add(tag)
	}
	const capped = findDuplicatePairs({ tasks, now, limit: 2 })
	assert.equal(capped.pairs.length, 2)
	assert.equal(capped.pairs[0].score, 1)
})

test('documentKey identifies the source document, not the task', () => {
	const excelA = task({ id: 'a', source: { type: 'excel', ref: 'D:\\x\\sheetA\\alpha需求表.xlsx#需求!R56' } })
	const excelA2 = task({ id: 'b', source: { type: 'excel', ref: 'd:/x/sheeta/alpha需求表.xlsx#需求!R62' } })
	const excelB = task({ id: 'c', source: { type: 'excel', ref: 'D:\\x\\sheetB\\beta需求表.xlsx#需求!R10' } })
	assert.equal(documentKey(excelA), documentKey(excelA2), 'slashes and case are normalized')
	assert.notEqual(documentKey(excelA), documentKey(excelB))
	assert.match(documentKey(excelA), /^file:/)
	const note = task({ id: 'd', source: { type: 'note', ref: 'D:\\x\\TaskNotes\\Tasks\\a.md' } })
	assert.equal(documentKey(note), 'file:d:\\x\\tasknotes\\tasks\\a.md')
	const web1 = task({ id: 'e', source: { type: 'web', ref: 'https://lists.example.com/sites/x/Lists/a#1' } })
	const web2 = task({ id: 'f', source: { type: 'web', ref: 'https://lists.example.com/sites/x/Lists/a?view=2#2' } })
	assert.equal(documentKey(web1), documentKey(web2), 'the query string is dropped')
	assert.match(documentKey(web1), /^url:/)
	// Chat cards are only ever compared against real documents.
	assert.equal(documentKey(task({ id: 'g', source: { type: 'chat', ref: 'panel' } })), 'task:g')
	assert.equal(documentKey(task({ id: 'h' })), 'task:h')
	assert.notEqual(documentKey(task({ id: 'g', source: { type: 'chat', ref: 'panel' } })), documentKey(task({ id: 'i', source: { type: 'chat', ref: 'panel' } })))
})

test('two rows of the same file never count as duplicates', () => {
	const sheet = 'D:\\x\\alpha需求表.xlsx'
	const sameExcel = findDuplicatePairs({
		tasks: [
			task({ id: 'x1', title: '同一需求', source: { type: 'excel', ref: `${sheet}#需求!R56` } }),
			task({ id: 'x2', title: '同一需求', source: { type: 'excel', ref: `${sheet}#需求!R62` } }),
		],
		now,
	})
	assert.equal(sameExcel.pairs.length, 0, 'R56 and R62 of one workbook are different tasks')

	const daily = 'D:\\x\\当日任务\\当日任务.md'
	const sameDaily = findDuplicatePairs({
		tasks: [
			task({ id: 'y68', title: '同一个条目', source: { type: 'note', ref: `${daily}#L68` } }),
			task({ id: 'y69', title: '同一个条目', source: { type: 'note', ref: `${daily}#L69` } }),
		],
		now,
	})
	assert.equal(sameDaily.pairs.length, 0, 'L68 and L69 of one daily note are different tasks')

	// Two different files with the same title DO pair up.
	const crossExcel = findDuplicatePairs({
		tasks: [
			task({ id: 'eA', title: '同一需求', source: { type: 'excel', ref: 'D:\\x\\sheetA\\alpha需求表.xlsx#需求!R56' } }),
			task({ id: 'eB', title: '同一需求', source: { type: 'excel', ref: 'D:\\x\\sheetB\\beta需求表.xlsx#需求!R56' } }),
		],
		now,
	})
	assert.equal(crossExcel.pairs.length, 1)
	assert.equal(crossExcel.pairs[0].reason, 'cross-file-same-title')
	assert.match(crossExcel.pairs[0].docs.a, /^file:/)

	const excelVsNote = findDuplicatePairs({
		tasks: [
			task({ id: 'e1', title: '同一需求', source: { type: 'excel', ref: 'D:\\x\\alpha需求表.xlsx#需求!R56' } }),
			task({ id: 'n1', title: '同一需求', source: { type: 'note', ref: 'D:\\x\\TaskNotes\\Tasks\\a.md' } }),
		],
		now,
	})
	assert.equal(excelVsNote.pairs.length, 1)
	assert.equal(excelVsNote.pairs[0].reason, 'cross-file-same-title')
	assert.equal(excelVsNote.pairs[0].docs.a.startsWith('file:'), true)
	assert.equal(excelVsNote.pairs[0].docs.b.startsWith('file:'), true)

	// Two items of one web list are the same document; a web item and a
	// note with the same title are a real cross-file pair.
	const webList = 'https://lists.example.com/sites/x/Lists/a'
	const sameWeb = findDuplicatePairs({
		tasks: [
			task({ id: 'w1', title: '同一条', source: { type: 'web', ref: `${webList}#1` } }),
			task({ id: 'w2', title: '同一条', source: { type: 'web', ref: `${webList}#2` } }),
		],
		now,
	})
	assert.equal(sameWeb.pairs.length, 0, 'items 1 and 2 of one list are different tasks')

	const webVsNote = findDuplicatePairs({
		tasks: [
			task({ id: 'w3', title: '同一条', source: { type: 'web', ref: `${webList}#3` } }),
			task({ id: 'n3', title: '同一条', source: { type: 'note', ref: 'D:\\x\\TaskNotes\\Tasks\\b.md' } }),
		],
		now,
	})
	assert.equal(webVsNote.pairs.length, 1)
	assert.equal(webVsNote.pairs[0].reason, 'cross-file-same-title')
	const docs = [webVsNote.pairs[0].docs.a, webVsNote.pairs[0].docs.b].sort()
	assert.match(docs[0], /^file:/)
	assert.match(docs[1], /^url:/)
})

test('GET /duplicates serves the pairs and honours ?limit=', async () => {
	const tasks = [
		task({ id: 't1', title: 'a100 最终的分析报告' }),
		task({ id: 't2', title: '最终的分析报告' }),
		task({ id: 't3', title: '完全不同的东西在这里' }),
	]
	const store = { read: () => ({ tasks, projects: [{ id: 'p1', name: '工作/alpha', kind: 'company-project' }] }) }
	const deps = { store, config: { duplicateLimit: 5 }, now, logger: quiet }
	const response = makeResponse()
	await handleApiRequest(deps, makeRequest({ url: '/api/local/task-hub/duplicates' }), response)
	assert.equal(response.status, 200)
	const body = response.json()
	assert.equal(body.ok, true)
	assert.equal(body.scanned, 3)
	assert.equal(body.pairs.length, 1)
	assert.equal(body.pairs[0].reason, 'cross-file-same-title')

	const capped = makeResponse()
	await handleApiRequest(deps, makeRequest({ url: '/api/local/task-hub/duplicates?limit=0' }), capped)
	assert.equal(capped.json().pairs.length, 1, 'an invalid limit falls back to the default')

	const wrongMethod = makeResponse()
	await handleApiRequest(deps, makeRequest({ method: 'POST', url: '/api/local/task-hub/duplicates' }), wrongMethod)
	assert.equal(wrongMethod.status, 405)
})
