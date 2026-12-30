import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { handleApiRequest } from '../lib/api.js'

const quiet = { warn() {}, error() {}, log() {} }

/** A minimal IncomingMessage. @param {{url?: string, method?: string, body?: object}} options - request. @returns {Readable} */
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

/** Call one route through the real handler. @param {object} deps - collaborators. @param {string} method - HTTP method. @param {string} route - path under the base. @param {object} [body] - JSON body. @returns {Promise<{status: number, body: object}>} */
async function call(deps, method, route, body) {
	const response = makeResponse()
	await handleApiRequest({ ...deps, logger: quiet, now: () => new Date('2026-12-10T12:00:00+08:00') }, makeRequest({ method, url: `/api/local/task-hub${route}`, body }), response)
	return { status: response.status, body: response.json() }
}

const deps = (intentPath) => ({ store: { read: () => ({ tasks: [], projects: [] }) }, quickAdd: { at: 0 }, quickAddIntentPath: intentPath })

test('GET /quickadd reads the helper intent file', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-quickadd-'))
	try {
		const intentPath = path.join(dir, '.quickadd-intent')
		await writeFile(intentPath, '1760000000000')
		const result = await call(deps(intentPath), 'GET', '/quickadd')
		assert.equal(result.status, 200)
		assert.equal(result.body.ok, true)
		assert.equal(result.body.at, 1760000000000)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('GET /quickadd without an intent file reports 0', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-quickadd-none-'))
	try {
		const result = await call(deps(path.join(dir, '.quickadd-intent')), 'GET', '/quickadd')
		assert.equal(result.status, 200)
		assert.equal(result.body.at, 0)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('a garbage intent file never breaks the poll', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-quickadd-junk-'))
	try {
		await writeFile(path.join(dir, '.quickadd-intent'), 'not-a-number')
		const result = await call(deps(path.join(dir, '.quickadd-intent')), 'GET', '/quickadd')
		assert.equal(result.status, 200)
		assert.equal(result.body.ok, true)
		assert.equal(result.body.at, 0)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('POST /quickadd stamps the intent file and serves it back on GET', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-quickadd-post-'))
	try {
		const intentPath = path.join(dir, '.quickadd-intent')
		const state = deps(intentPath)
		const first = await call(state, 'POST', '/quickadd', {})
		assert.ok(first.body.at > 0, 'intent timestamp is set')
		const text = await readFile(intentPath, 'utf8')
		assert.equal(Number.parseInt(text, 10), first.body.at, 'file mirrors the POST')
		const readBack = await call(state, 'GET', '/quickadd')
		assert.equal(readBack.body.at, first.body.at)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('PUT /quickadd is rejected with 405', async () => {
	const result = await call(deps('.'), 'PUT', '/quickadd', {})
	assert.equal(result.status, 405)
	assert.equal(result.body.ok, false)
})

test('untrusted requests never reach /quickadd', async () => {
	const response = makeResponse()
	const request = makeRequest({ method: 'POST', url: '/api/local/task-hub/quickadd', body: {} })
	request.headers = { host: '127.0.0.1:51779' } // missing x-task-hub
	await handleApiRequest({ ...deps('.'), logger: quiet }, request, response)
	assert.equal(response.status, 403)
})
