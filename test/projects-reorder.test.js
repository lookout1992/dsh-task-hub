/**
 * Project row order: store-level reorder, ordered snapshots, and the live
 * `POST /projects/reorder` + `GET /state` routes (driven through the real
 * request handler with a fake HTTP pair — no server is started).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import { TaskStore, compareProjects, sortProjects } from '../lib/store.js'
import { buildStateView, handleApiRequest } from '../lib/api.js'

const quiet = { info() {}, warn() {}, error() {} }
const now = () => new Date(2026, 10, 27, 10, 0, 0)

/** Fresh store in a temp directory. @returns {Promise<{dir: string, store: TaskStore}>} */
async function makeStore() {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-order-'))
	const store = new TaskStore({ dataDir: dir, machineId: 'testmach', logger: quiet, now })
	await store.init()
	// The open-source store ships no seed projects; these tests need a fixed
	// row of eight, so create them explicitly (ids p1..p8 in creation order).
	for (let index = 1; index <= 8; index += 1) {
		await store.projects('add', { name: `测试/项目${index}`, kind: 'company-misc' })
	}
	return { dir, store }
}

/** A minimal IncomingMessage over a JSON body. @param {{method?: string, url?: string, body?: object}} options - request. @returns {Readable} */
function makeRequest(options = {}) {
	const request = new Readable({ read() {} })
	request.method = options.method ?? 'GET'
	request.url = options.url ?? '/'
	request.headers = {
		host: '127.0.0.1:51779',
		'x-task-hub': '1',
		'sec-fetch-site': 'same-origin',
	}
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
		headers: {},
		chunks: [],
		writeHead(status, headers) {
			this.status = status
			Object.assign(this.headers, headers ?? {})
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
	await handleApiRequest(
		{ ...deps, logger: quiet, now },
		makeRequest({ method, url: `/api/local/task-hub${route}`, body }),
		response,
	)
	return { status: response.status, body: response.json() }
}

test('compareProjects orders by order then id', () => {
	const list = [
		{ id: 'p2', order: 2 },
		{ id: 'p1', order: 1 },
		{ id: 'p3', order: 1 },
		{ id: 'p4', order: 0 },
	]
	assert.deepEqual(sortProjects(list).map((project) => project.id), ['p4', 'p1', 'p3', 'p2'])
	assert.equal(compareProjects({ id: 'a' }, { id: 'b' }) < 0, true, 'missing order counts as 0')
})

test('reorderProjects rewrites the listed order and keeps unknown ids untouched', async () => {
	const { dir, store } = await makeStore()
	const before = store.projectsOrdered().map((project) => project.id)
	assert.deepEqual(before, ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'])

	const moved = await store.reorderProjects(['p3', 'p1', 'p2'])
	assert.deepEqual(moved.projects.map((project) => project.id), ['p3', 'p1', 'p2', 'p4', 'p5', 'p6', 'p7', 'p8'])
	assert.deepEqual(moved.projects.slice(0, 3).map((project) => project.order), [0, 1, 2])
	// Unlisted projects keep their previous order value (3..7).
	assert.deepEqual(moved.projects.slice(3).map((project) => project.order), [3, 4, 5, 6, 7])
	assert.deepEqual(store.projectsList().map((project) => project.id).slice(0, 3), ['p3', 'p1', 'p2'])

	// Unknown ids and repeats are skipped; each listed id takes its ARRAY index
	// as the new order. Unlisted projects keep their previous order, so they may
	// interleave with the new sequence (and colliding orders fall back to id).
	const noisy = await store.reorderProjects(['p8', 'nope', 'p8', 42, 'p7'])
	assert.deepEqual(noisy.projects.map((project) => project.id), ['p3', 'p8', 'p1', 'p2', 'p4', 'p5', 'p7', 'p6'])
	assert.equal(noisy.projects.length, 8)
	await assert.rejects(() => store.reorderProjects('p1'), /ids 必须是数组/)

	// The new order is persisted for the next load.
	const reopened = new TaskStore({ dataDir: dir, machineId: 'testmach', logger: quiet, now })
	const reloaded = await reopened.init()
	assert.deepEqual(sortProjects(reloaded.projects).map((project) => project.id), ['p3', 'p8', 'p1', 'p2', 'p4', 'p5', 'p7', 'p6'])
	await rm(dir, { recursive: true, force: true })
})

test('buildStateView returns projects in row order', async () => {
	const { dir, store } = await makeStore()
	await store.reorderProjects(['p7', 'p2'])
	const view = buildStateView(store.read(), now())
	assert.deepEqual(view.projects.map((project) => project.id), ['p1', 'p7', 'p2', 'p3', 'p4', 'p5', 'p6', 'p8'])
	// A raw file loaded without `order` still renders deterministically by id.
	const legacy = buildStateView({ meta: {}, projects: [{ id: 'p9' }, { id: 'p1' }, { id: 'p2', order: 5 }], tasks: [] }, now())
	assert.deepEqual(legacy.projects.map((project) => project.id), ['p1', 'p9', 'p2'])
	await rm(dir, { recursive: true, force: true })
})

test('POST /projects/reorder persists and returns the ordered list', async () => {
	const { dir, store } = await makeStore()
	const patrol = { run: async () => ({ alerts: [] }), state: () => ({}) }
	const deps = { store, patrol }

	const response = await call(deps, 'POST', '/projects/reorder', { ids: ['p5', 'p1', 'p3'] })
	assert.equal(response.status, 200)
	assert.equal(response.body.ok, true)
	// Unlisted p2 keeps order 1, so it lands right after the renumbered p1.
	assert.deepEqual(response.body.projects.map((project) => project.id), ['p5', 'p1', 'p2', 'p3', 'p4', 'p6', 'p7', 'p8'])
	assert.deepEqual(response.body.projects.slice(0, 3).map((project) => project.order), [0, 1, 1])

	// The panel's next /state read sees the same order.
	const state = await call(deps, 'GET', '/state')
	assert.deepEqual(state.body.projects.map((project) => project.id), response.body.projects.map((project) => project.id))

	// Empty body / missing ids is a no-op, not an error.
	const empty = await call(deps, 'POST', '/projects/reorder', {})
	assert.equal(empty.body.ok, true)
	assert.equal(empty.body.projects.length, 8)

	// Wrong method is refused before touching data.
	const wrong = await call(deps, 'GET', '/projects/reorder')
	assert.equal(wrong.status, 405)
	await rm(dir, { recursive: true, force: true })
})
