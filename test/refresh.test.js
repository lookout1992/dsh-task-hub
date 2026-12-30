/**
 * Two acceptance regressions:
 *
 * ① `task_add` / `POST /task` with a `waiting_on` value must land in `waiting`
 *   (and an orphan reason on an explicit non-waiting status must not be stored).
 * ② Read routes must serve the CURRENT file, not a stale in-memory snapshot left
 *   behind by a hot reload — `refreshFromDiskIfChanged()` converges the store.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import { TaskStore, resolveAddStatus } from '../lib/store.js'
import { handleApiRequest } from '../lib/api.js'

const quiet = { info() {}, warn() {}, error() {} }
const now = () => new Date(2026, 10, 27, 16, 40, 0)

/** A fresh store. @returns {Promise<{dir: string, store: TaskStore, file: string}>} */
async function makeStore() {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-refresh-'))
	const store = new TaskStore({ dataDir: dir, machineId: 'testmach', logger: quiet, now })
	await store.init()
	// No seed projects: add one so addTask has a default home.
	await store.projects('add', { name: '工作/alpha', kind: 'company-project' })
	return { dir, store, file: path.join(dir, 'tasks.json') }
}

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
	await handleApiRequest({ ...deps, logger: quiet, now }, makeRequest({ method, url: `/api/local/task-hub${route}`, body }), response)
	return { status: response.status, body: response.json() }
}

/** Overwrite the data file behind a store's back. @param {string} file - path. @param {object} state - new JSON. @returns {Promise<void>} */
async function writeExternally(file, state) {
	await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
	const stamp = new Date(Date.now() + 5000)
	await utimes(file, stamp, stamp)
}

test('resolveAddStatus keeps waiting_on and status consistent', () => {
	assert.deepEqual(resolveAddStatus(undefined, '老王'), { status: 'waiting', waiting_on: '老王' })
	assert.deepEqual(resolveAddStatus('', '  老王  '), { status: 'waiting', waiting_on: '老王' })
	assert.deepEqual(resolveAddStatus(undefined, undefined), { status: undefined, waiting_on: undefined })
	assert.deepEqual(resolveAddStatus('todo', '老王'), { status: 'todo', waiting_on: null }, 'an orphan reason is dropped')
	assert.deepEqual(resolveAddStatus('doing', ''), { status: 'doing', waiting_on: undefined })
	assert.deepEqual(resolveAddStatus('waiting', '等 design 回复'), { status: 'waiting', waiting_on: '等 design 回复' })
})

test('POST /task with waiting_on lands in waiting; an explicit status wins', async () => {
	const { dir, store } = await makeStore()
	const deps = { store, config: {}, patrol: { run: async () => ({ alerts: [] }), state: () => ({}) } }
	try {
		const implicit = await call(deps, 'POST', '/task', {
			title: '给alpha出timing总结报告',
			due: '2026-11-28T18:00+08:00',
			priority: 'P0',
			projects: ['alpha'],
			waiting_on: '老王',
		})
		assert.equal(implicit.body.ok, true)
		assert.equal(implicit.body.task.status, 'waiting')
		assert.equal(implicit.body.task.waiting_on, '老王')

		const explicit = await call(deps, 'POST', '/task', {
			title: '显式 todo 带 waiting_on',
			status: 'todo',
			waiting_on: '老王',
		})
		assert.equal(explicit.body.task.status, 'todo')
		assert.equal(explicit.body.task.waiting_on, null, 'nothing contradictory is stored')

		const waiting = await call(deps, 'POST', '/task', {
			title: '显式 waiting',
			status: 'waiting',
			waiting_on: '等 design 回复',
		})
		assert.equal(waiting.body.task.status, 'waiting')
		assert.equal(waiting.body.task.waiting_on, '等 design 回复')

		// The stored file agrees with what the API returned.
		const saved = JSON.parse(await readFile(path.join(dir, 'tasks.json'), 'utf8'))
		const first = saved.tasks.find((task) => task.title === '给alpha出timing总结报告')
		assert.equal(first.status, 'waiting')
		assert.equal(saved.tasks.find((task) => task.title === '显式 todo 带 waiting_on').waiting_on, null)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('refreshFromDiskIfChanged picks up an external write', async () => {
	const { dir, store, file } = await makeStore()
	try {
		assert.deepEqual(await store.refreshFromDiskIfChanged(), { reloaded: false }, 'nothing changed yet')
		const state = JSON.parse(await readFile(file, 'utf8'))
		state.meta.seq = 999
		state.tasks.push({
			id: 't999',
			title: '外部写入的任务',
			status: 'todo',
			priority: 'P1',
			projects: [],
			tags: [],
			notes: [],
			assignee: null,
			watch: false,
			created_at: '2026-11-27T16:00+08:00',
			done_at: null,
			due: null,
			remind_at: null,
			every: null,
			source: { type: 'chat', ref: 'external' },
			external_key: null,
			parent: null,
			depends: [],
			acceptance: { criteria: '', evidence: '' },
			state_log: [],
			escalate_count: 0,
		})
		await writeExternally(file, state)
		const refreshed = await store.refreshFromDiskIfChanged()
		assert.deepEqual(refreshed, { reloaded: true })
		const read = store.read()
		assert.equal(read.meta.seq, 999)
		assert.equal(read.tasks.some((task) => task.id === 't999'), true)
		// A second call is a no-op.
		assert.deepEqual(await store.refreshFromDiskIfChanged(), { reloaded: false })
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('a second store instance sees what the first one wrote', async () => {
	const { dir, store: writer } = await makeStore()
	const reader = new TaskStore({ dataDir: dir, machineId: 'testmach', logger: quiet, now })
	await reader.init()
	try {
		await writer.addTask({ title: 'A 写入的任务', source: { type: 'chat', ref: 'test' } })
		const before = reader.read().tasks.length
		const refreshed = await reader.refreshFromDiskIfChanged()
		assert.deepEqual(refreshed, { reloaded: true })
		const after = reader.read().tasks
		assert.equal(after.length, before + 1)
		assert.equal(after.some((task) => task.title === 'A 写入的任务'), true)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('GET /state never serves a stale snapshot', async () => {
	const { dir, store, file } = await makeStore()
	const deps = { store, config: {}, patrol: { run: async () => ({ alerts: [] }), state: () => null } }
	/** One minimal task record. @param {string} id - task id. @param {string} title - title. @returns {object} */
	const taskRecord = (id, title) => ({
		id,
		title,
		status: 'waiting',
		priority: 'P0',
		projects: ['p2'],
		tags: [],
		notes: [],
		assignee: null,
		watch: false,
		waiting_on: '老王',
		created_at: '2026-11-27T16:35+08:00',
		done_at: null,
		due: null,
		remind_at: null,
		every: null,
		source: { type: 'chat', ref: 'external' },
		external_key: null,
		parent: null,
		depends: [],
		acceptance: { criteria: '', evidence: '' },
		state_log: [],
		escalate_count: 0,
	})
	try {
		const first = await call(deps, 'GET', '/state')
		assert.equal(first.body.tasks.length, 0)
		const firstSeq = first.body.meta.seq

		// External write behind the store's back (another fiber / another process).
		const state = JSON.parse(await readFile(file, 'utf8'))
		state.tasks.push(taskRecord('t180', '给2212出timing总结报告'))
		await writeExternally(file, state)

		const second = await call(deps, 'GET', '/state')
		assert.equal(second.body.tasks.length, 1, 'the read route refreshed the store')
		assert.equal(second.body.tasks[0].id, 't180')
		assert.equal(second.body.tasks[0].status, 'waiting')
		assert.equal(second.body.meta.seq, Math.max(firstSeq, 180))

		// A second external write (new size AND new mtime) is picked up again.
		const fresh = JSON.parse(await readFile(file, 'utf8'))
		fresh.tasks.push(taskRecord('t181', '第二条外部任务'))
		await writeExternally(file, fresh)
		const third = await call(deps, 'GET', '/state')
		assert.equal(third.body.tasks.length, 2)

		// Even with the mtime forced back, a changed SIZE must trigger a reload.
		const beforeStat = await stat(file)
		const sizeState = JSON.parse(await readFile(file, 'utf8'))
		sizeState.projects = []
		await writeFile(file, `${JSON.stringify(sizeState, null, 2)}\n`, 'utf8')
		await utimes(file, beforeStat.atime, beforeStat.mtime)
		await call(deps, 'GET', '/state')
		assert.equal(store.read().projects.length, 0, 'the size change forced a reload')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('GET /projects/suggestions and GET /duplicates also refresh', async () => {
	const { dir, store, file } = await makeStore()
	const templates = {
		list: async () => [{ id: 'tplA', name: 'A', kind: 'company-project', items: [{ title: '模板项', default_priority: 'P1', typical_days: 1 }] }],
		save: async () => [],
	}
	const deps = { store, templates, config: {}, patrol: { run: async () => ({ alerts: [] }), state: () => null } }
	try {
		const before = await call(deps, 'GET', '/projects/suggestions?kind=company-project')
		assert.equal(before.body.ok, true)
		const state = JSON.parse(await readFile(file, 'utf8'))
		state.tasks.push({
			id: 't200',
			title: '外部写入的历史任务',
			status: 'todo',
			priority: 'P0',
			projects: ['p1'],
			tags: [],
			notes: [],
			assignee: null,
			watch: false,
			created_at: '2026-11-27T16:00+08:00',
			done_at: null,
			due: null,
			remind_at: null,
			every: null,
			source: { type: 'chat', ref: 'external' },
			external_key: null,
			parent: null,
			depends: [],
			acceptance: { criteria: '', evidence: '' },
			state_log: [],
			escalate_count: 0,
		})
		await writeExternally(file, state)
		const after = await call(deps, 'GET', '/projects/suggestions?kind=company-project')
		assert.equal(after.body.items.some((item) => item.title === '外部写入的历史任务'), true)

		const duplicates = await call(deps, 'GET', '/duplicates')
		assert.equal(duplicates.body.scanned, 1, 'the duplicate scan saw the refreshed task')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})
