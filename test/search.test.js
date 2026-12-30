import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import {
	buildSearchIndex,
	tokenizeQuery,
	scoreTokens,
	runSearch,
} from '../lib/search.js'
import { handleApiRequest } from '../lib/api.js'

const PROJECTS = [
	{ id: 'p1', name: '工作/alpha' },
	{ id: 'p9', name: '杂事' },
]
const TASKS = [
	{ id: 't1', title: '修复验收报出的bug', status: 'done', priority: 'P0', projects: ['p1'], detail: '回归测试通过', tags: ['test'], attachments: [{ name: '波形.png', file: 'attachments/t1/a.png' }] },
	{ id: 't2', title: '整理报销台账', status: 'todo', priority: 'P2', projects: ['p9'], detail: '', notes: ['等财务确认'] },
	{ id: 't3', title: 'beta 功耗分析', status: 'doing', projects: [], due: '2026-12-25T18:00' },
]

test('buildSearchIndex packs id/status/project/title/excerpt/attachments per line', () => {
	const lines = buildSearchIndex(TASKS, PROJECTS)
	assert.equal(lines.length, 3)
	assert.match(lines[0], /^t1 \[done\] P0 \| alpha \| 修复验收报出的bug/)
	assert.match(lines[0], /回归测试通过/)
	assert.match(lines[0], /附件:波形\.png/)
	assert.match(lines[0], /标签:test/)
	assert.match(lines[2], /beta 功耗分析/)
	assert.match(lines[2], /截止:2026-12-25/)
})

test('tokenizeQuery splits on whitespace and punctuation, lowercased', () => {
	assert.deepEqual(tokenizeQuery('功耗 分析'), ['功耗', '分析'])
	assert.deepEqual(tokenizeQuery('  alpha, BETA，gamma；'), ['alpha', 'beta', 'gamma'])
	assert.deepEqual(tokenizeQuery('   '), [])
})

test('scoreTokens counts hits and normalizes to 0..1', () => {
	assert.deepEqual(scoreTokens('alpha beta', ['alpha']), { hits: 1, score: 1 })
	assert.deepEqual(scoreTokens('alpha beta', ['alpha', 'beta']), { hits: 2, score: 1 })
	assert.deepEqual(scoreTokens('alpha beta', ['alpha', 'gamma']), { hits: 1, score: 0.5 })
	assert.deepEqual(scoreTokens('alpha', []), { hits: 0, score: 0 })
})

test('runSearch rejects an empty query', async () => {
	const empty = await runSearch({ query: '   ', tasks: TASKS, projects: PROJECTS })
	assert.equal(empty.ok, false)
	assert.equal(empty.error, 'invalid-input')
})

test('runSearch matches tokens across the whole index and ranks all-token hits first', async () => {
	const result = await runSearch({ query: '功耗 分析', tasks: TASKS, projects: PROJECTS })
	assert.equal(result.ok, true)
	assert.equal(result.results[0].id, 't3')
	assert.equal(result.results[0].title, 'beta 功耗分析')
	assert.ok(result.results[0].score > 0 && result.results[0].score <= 1)

	const single = await runSearch({ query: 'alpha', tasks: TASKS, projects: PROJECTS })
	assert.deepEqual(single.results.map((entry) => entry.id), ['t1'])
})

test('runSearch returns an empty list when nothing matches', async () => {
	const result = await runSearch({ query: '不存在的关键词', tasks: TASKS, projects: PROJECTS })
	assert.equal(result.ok, true)
	assert.deepEqual(result.results, [])
})

// --- route layer (real handleApiRequest) --------------------------------------

const quiet = { warn() {}, error() {}, log() {} }

function makeRequest(options = {}) {
	const request = new Readable({ read() {} })
	request.method = options.method ?? 'GET'
	request.url = options.url ?? '/'
	request.headers = { host: '127.0.0.1:51779', 'x-task-hub': '1', 'sec-fetch-site': 'same-origin' }
	request.socket = { remoteAddress: '127.0.0.1' }
	if (options.body === undefined) request.push(null)
	else {
		request.push(JSON.stringify(options.body))
		request.push(null)
	}
	return request
}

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

async function callRoute(deps, method, route, body) {
	const response = makeResponse()
	await handleApiRequest(
		{ ...deps, logger: quiet, now: () => new Date('2026-12-15T12:00:00+08:00') },
		makeRequest({ method, url: `/api/local/task-hub${route}`, body }),
		response,
	)
	return { status: response.status, body: response.json() }
}

const routeDeps = () => ({
	store: { read: () => ({ tasks: TASKS, projects: PROJECTS }) },
	config: { dataDir: '.' },
})

test('POST /search/ai returns local results through the route', async () => {
	const result = await callRoute(routeDeps(), 'POST', '/search/ai', { query: '功耗' })
	assert.equal(result.status, 200)
	assert.equal(result.body.ok, true)
	assert.equal(result.body.results.length, 1)
	assert.equal(result.body.results[0].id, 't3')
	assert.equal(result.body.results[0].title, 'beta 功耗分析')
})

test('POST /search/ai rejects an empty query and wrong methods', async () => {
	const empty = await callRoute(routeDeps(), 'POST', '/search/ai', { query: '' })
	assert.equal(empty.status, 200)
	assert.equal(empty.body.ok, false)
	assert.equal(empty.body.error, 'invalid-input')
	const wrongMethod = await callRoute(routeDeps(), 'GET', '/search/ai')
	assert.equal(wrongMethod.status, 405)
})
