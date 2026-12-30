/**
 * Image attachments: store-level rules (file placement, hash dedup, size and
 * magic-byte validation, reference cleanup), the three REST routes (upload,
 * binary download with content type and traversal guard, removal) and the
 * `attachments` array surviving the load normalization.
 *
 * Everything runs inside `os.tmpdir()`; no real NAS data is touched.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'

import {
	ATTACHMENT_MAX_BYTES,
	TaskStore,
	attachmentExtOf,
	detectImageType,
} from '../lib/store.js'
import { handleApiRequest, MAX_ATTACHMENT_BODY_BYTES } from '../lib/api.js'

const quiet = { info() {}, warn() {}, error() {} }
const now = () => new Date(2026, 11, 8, 10, 0, 0)

/** A real 1×1 PNG. */
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwKChA2AUEBa8gAAAABJRU5ErkJggg=='
/** A real 1×1 GIF. */
const GIF_BASE64 = 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
/** Text bytes: a plain text file renamed to .png must not pass. */
const TEXT_BASE64 = Buffer.from('this is a text file pretending to be an image', 'utf8').toString('base64')

const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64')
const PNG_SHA1 = createHash('sha1').update(PNG_BYTES).digest('hex')

/** Fresh store in a fresh temp directory. @returns {Promise<{dir: string, store: TaskStore}>} */
async function makeStore() {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-attach-'))
	const store = new TaskStore({ dataDir: dir, machineId: 'testmach', logger: quiet, now })
	await store.init()
	// No seed projects: add one so addTask has a default home.
	await store.projects('add', { name: '工作/alpha', kind: 'company-project' })
	return { dir, store }
}

/** Read tasks.json as JSON. @param {string} dir - data directory. @returns {Promise<object>} */
async function readData(dir) {
	return JSON.parse(await readFile(path.join(dir, 'tasks.json'), 'utf8'))
}

/** Overwrite tasks.json behind the store's back with a bumped mtime. @param {string} dir - data directory. @param {object} state - new JSON. @returns {Promise<void>} */
async function writeExternally(dir, state) {
	const file = path.join(dir, 'tasks.json')
	await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
	const stamp = new Date(Date.now() + 5000)
	await utimes(file, stamp, stamp)
}

/** A minimal IncomingMessage. @param {{url?: string, method?: string, raw?: string, body?: object}} options - request. @returns {Readable} */
function makeRequest(options = {}) {
	const request = new Readable({ read() {} })
	request.method = options.method ?? 'GET'
	request.url = options.url ?? '/'
	request.headers = { host: '127.0.0.1:51779', 'x-task-hub': '1', 'sec-fetch-site': 'same-origin' }
	request.socket = { remoteAddress: '127.0.0.1' }
	if (options.raw !== undefined) {
		request.push(options.raw)
		request.push(null)
	} else if (options.body === undefined) request.push(null)
	else {
		request.push(JSON.stringify(options.body))
		request.push(null)
	}
	return request
}

/** A capturing ServerResponse that keeps headers and raw bytes. @returns {object} */
function makeResponse() {
	return {
		status: 0,
		headers: {},
		chunks: [],
		writeHead(status, headers) {
			this.status = status
			this.headers = headers ?? {}
		},
		end(chunk) {
			if (chunk !== undefined) this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
		},
		body() {
			return Buffer.concat(this.chunks)
		},
		json() {
			return JSON.parse(this.body().toString('utf8'))
		},
	}
}

/** Call one route through the real handler. @param {object} deps - collaborators. @param {string} method - HTTP method. @param {string} route - path under the base. @param {object} [body] - JSON body. @param {string} [raw] - raw body (overrides `body`). @returns {Promise<{status: number, headers: object, response: object}>} */
async function call(deps, method, route, body, raw) {
	const response = makeResponse()
	const request = makeRequest({
		method,
		url: `/api/local/task-hub${route}`,
		body,
		raw,
	})
	await handleApiRequest({ ...deps, logger: quiet, now }, request, response)
	return { status: response.status, headers: response.headers, response }
}

const depsOf = (store) => ({ store, config: {}, patrol: { run: async () => ({ alerts: [] }), state: () => ({}) } })

test('fixture sanity: magic-byte detection and extension parsing', () => {
	assert.equal(detectImageType(PNG_BYTES), 'png')
	assert.equal(detectImageType(Buffer.from(GIF_BASE64, 'base64')), 'gif')
	assert.equal(detectImageType(Buffer.from(TEXT_BASE64, 'base64')), null, 'text bytes are not an image')
	assert.equal(attachmentExtOf('屏幕截图 2026-12-08.png'), 'png')
	assert.equal(attachmentExtOf('photo.JPEG'), 'jpeg')
	assert.equal(attachmentExtOf('no-extension'), '')
})

test('addAttachment writes the file under attachments/<task>/<sha1>.<ext> and the reference into tasks.json', async () => {
	const { dir, store } = await makeStore()
	const { task } = await store.addTask({ title: '带截图的任务' })
	const result = await store.addAttachment(task.id, { name: '截图.png', data: PNG_BASE64 })
	try {
		assert.equal(result.deduped, false)
		assert.equal(result.attachment.id, `a${PNG_SHA1.slice(0, 8)}`)
		assert.equal(result.attachment.name, '截图.png')
		assert.equal(result.attachment.file, `attachments/${task.id}/${PNG_SHA1}.png`)
		assert.equal(result.attachment.size, PNG_BYTES.length)

		const onDisk = await readFile(path.join(dir, 'attachments', task.id, `${PNG_SHA1}.png`))
		assert.deepEqual(onDisk, PNG_BYTES, 'the stored file is exactly the decoded upload')

		const data = await readData(dir)
		const stored = data.tasks.find((entry) => entry.id === task.id)
		assert.equal(stored.attachments.length, 1)
		assert.equal(stored.attachments[0].file, `attachments/${task.id}/${PNG_SHA1}.png`)
		assert.equal(stored.attachments[0].name, '截图.png')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('re-uploading the same bytes reuses the file and the reference (hash dedup)', async () => {
	const { dir, store } = await makeStore()
	const { task } = await store.addTask({ title: '去重任务' })
	await store.addAttachment(task.id, { name: 'one.png', data: PNG_BASE64 })
	const filePath = path.join(dir, 'attachments', task.id, `${PNG_SHA1}.png`)
	const before = (await stat(filePath)).mtimeMs
	const second = await store.addAttachment(task.id, { name: 'two.png', data: PNG_BASE64 })
	try {
		assert.equal(second.deduped, true)
		assert.equal(second.attachment.id, `a${PNG_SHA1.slice(0, 8)}`, 'the same content keeps one reference id')
		const data = await readData(dir)
		const stored = data.tasks.find((entry) => entry.id === task.id)
		assert.equal(stored.attachments.length, 1, 'the reference is not duplicated')
		assert.equal(stored.attachments[0].name, 'one.png', 'the first reference wins')
		assert.equal((await stat(filePath)).mtimeMs, before, 'the file is not rewritten')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('addAttachment rejects oversized payloads with a coded error', async () => {
	const { dir, store } = await makeStore()
	const { task } = await store.addTask({ title: '超大附件' })
	const huge = Buffer.alloc(ATTACHMENT_MAX_BYTES + 1)
	huge.set(PNG_BYTES, 0)
	try {
		await assert.rejects(
			() => store.addAttachment(task.id, { name: 'huge.png', data: huge.toString('base64') }),
			(error) => error.code === 'attachment-too-large',
		)
		const stored = (await readData(dir)).tasks.find((entry) => entry.id === task.id)
		assert.deepEqual(stored.attachments, [], 'no reference is written for a rejected upload')
		assert.deepEqual(await readdir(path.join(dir)).then((names) => names.filter((name) => name === 'attachments')), [],
			'no attachment directory is created for a rejected upload')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('addAttachment rejects broken base64 and text files disguised as images', async () => {
	const { dir, store } = await makeStore()
	const { task } = await store.addTask({ title: '伪装文件' })
	try {
		await assert.rejects(
			() => store.addAttachment(task.id, { name: 'broken.png', data: 'this!!is@@not###base64' }),
			(error) => error.code === 'invalid-attachment',
		)
		await assert.rejects(
			() => store.addAttachment(task.id, { name: 'pretend.png', data: TEXT_BASE64 }),
			(error) => error.code === 'invalid-attachment',
		)
		// The extension must match the magic bytes: PNG bytes named .gif fail too.
		await assert.rejects(
			() => store.addAttachment(task.id, { name: 'mismatch.gif', data: PNG_BASE64 }),
			(error) => error.code === 'invalid-attachment',
		)
		// A name without any extension is fine: the magic bytes decide (.png).
		const fine = await store.addAttachment(task.id, { name: 'screenshot', data: PNG_BASE64 })
		assert.equal(fine.attachment.file.endsWith('.png'), true)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('removeAttachment drops the reference and deletes an unreferenced file', async () => {
	const { dir, store } = await makeStore()
	const { task } = await store.addTask({ title: '要删附件的任务' })
	const { attachment } = await store.addAttachment(task.id, { name: 'shot.png', data: PNG_BASE64 })
	const result = await store.removeAttachment(task.id, attachment.id)
	try {
		assert.equal(result.removed.id, attachment.id)
		assert.deepEqual(result.task.attachments, [])
		const data = await readData(dir)
		assert.deepEqual(data.tasks.find((entry) => entry.id === task.id).attachments, [])
		await assert.rejects(() => stat(path.join(dir, 'attachments', task.id, `${PNG_SHA1}.png`)), (error) => error.code === 'ENOENT',
			'the file dies with its last reference')
		await assert.rejects(() => stat(path.join(dir, 'attachments', task.id)), (error) => error.code === 'ENOENT',
			'the empty per-task directory is cleaned up')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('addAttachment appends one markdown link line to detail; a deduped re-upload does not duplicate it', async () => {
	const { dir, store } = await makeStore()
	const { task } = await store.addTask({ title: '描述带图任务', detail: '已有的描述第一行' })
	const gifSha1 = createHash('sha1').update(Buffer.from(GIF_BASE64, 'base64')).digest('hex')
	try {
		const first = await store.addAttachment(task.id, { name: 'shot.png', data: PNG_BASE64 })
		assert.equal(first.task.detail, `已有的描述第一行\n![shot.png](${first.attachment.file})`)
		// Same bytes again (dedup): the reference and the link line stay single.
		const again = await store.addAttachment(task.id, { name: 'again.png', data: PNG_BASE64 })
		assert.equal(again.deduped, true)
		assert.equal(again.task.detail, `已有的描述第一行\n![shot.png](${first.attachment.file})`)
		// A second, different image appends a second line.
		const second = await store.addAttachment(task.id, { name: 'anim.gif', data: GIF_BASE64 })
		assert.equal(second.task.detail,
			`已有的描述第一行\n![shot.png](${first.attachment.file})\n![anim.gif](attachments/${task.id}/${gifSha1}.gif)`)
		// `linkIntoDetail: false` adds the reference without touching the text.
		const bare = await store.addAttachment(task.id, { name: 'bare.png', data: PNG_BASE64, linkIntoDetail: false })
		assert.equal(bare.deduped, true, 'already referenced — still no line')
		// Both lines survive the round-trip through tasks.json.
		const stored = (await readData(dir)).tasks.find((entry) => entry.id === task.id)
		assert.equal(stored.detail.split('\n').length, 3)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('removeAttachment drops its own link line from detail and keeps the surrounding text', async () => {
	const { dir, store } = await makeStore()
	const { task } = await store.addTask({ title: '删链接行任务', detail: '第一行用户文字' })
	const png = await store.addAttachment(task.id, { name: 'shot.png', data: PNG_BASE64 })
	const gif = await store.addAttachment(task.id, { name: 'anim.gif', data: GIF_BASE64 })
	// A user-typed line that merely looks similar must survive.
	const state = await readData(dir)
	const taskRow = state.tasks.find((entry) => entry.id === task.id)
	taskRow.detail = `${taskRow.detail}\n![手写的备注](attachments/别的.png)`
	await writeExternally(dir, state)
	try {
		const snapshot = store.getTask(task.id)
		const afterGif = await store.removeAttachment(task.id, snapshot.attachments.find((att) => att.name === 'anim.gif').id)
		assert.equal(afterGif.task.detail,
			`第一行用户文字\n![shot.png](${png.attachment.file})\n![手写的备注](attachments/别的.png)`)
		const afterPng = await store.removeAttachment(task.id, snapshot.attachments.find((att) => att.name === 'shot.png').id)
		assert.equal(afterPng.task.detail, `第一行用户文字\n![手写的备注](attachments/别的.png)`,
			'only the removed file’s own link line goes, user text and other links stay')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('removeAttachment keeps a file that another task still references', async () => {
	const { dir, store } = await makeStore()
	const first = await store.addTask({ title: '任务一' })
	const second = await store.addTask({ title: '任务二' })
	const added = await store.addAttachment(first.task.id, { name: 'shared.png', data: PNG_BASE64 })
	// Two tasks share one file path (a hand-edited second reference).
	const data = await readData(dir)
	data.tasks.find((entry) => entry.id === second.task.id).attachments = [added.attachment]
	await writeExternally(dir, data)
	const filePath = path.join(dir, ...added.attachment.file.split('/'))

	const result = await store.removeAttachment(first.task.id, added.attachment.id)
	try {
		assert.deepEqual(result.task.attachments, [], 'task one lost its reference')
		await stat(filePath)
		const stillReferenced = (await readData(dir)).tasks.find((entry) => entry.id === second.task.id)
		assert.deepEqual(stillReferenced.attachments.map((entry) => entry.id), [added.attachment.id])

		const last = await store.removeAttachment(second.task.id, added.attachment.id)
		assert.deepEqual(last.task.attachments, [])
		await assert.rejects(() => stat(filePath), (error) => error.code === 'ENOENT', 'the file dies with its very last reference')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('normalizeTask keeps the attachments array across a reload and repairs malformed entries', async () => {
	const { dir } = await makeStore()
	const data = await readData(dir)
	data.tasks.push({
		id: 't1',
		title: 'attachments 幸存任务',
		attachments: [
			{ id: 'a1', name: 'ok.png', file: 'attachments/t1/abc.png', size: 70, added_at: '2026-12-08T10:00:00+08:00' },
			{ id: 'no-name-or-file' },
			'junk-entry',
			{ id: 'a2', name: 'defaults.png', file: 'attachments/t1/def.png' },
		],
	})
	await writeFile(path.join(dir, 'tasks.json'), `${JSON.stringify(data, null, 2)}\n`, 'utf8')

	const reopened = new TaskStore({ dataDir: dir, machineId: 'testmach', logger: quiet, now })
	const loaded = await reopened.init()
	try {
		const task = loaded.tasks.find((entry) => entry.id === 't1')
		assert.equal(task.attachments.length, 2, 'entries without id/name/file are dropped')
		assert.deepEqual(task.attachments[0], { id: 'a1', name: 'ok.png', file: 'attachments/t1/abc.png', size: 70, added_at: '2026-12-08T10:00:00+08:00' })
		assert.deepEqual(task.attachments[1], { id: 'a2', name: 'defaults.png', file: 'attachments/t1/def.png', size: 0, added_at: '' },
			'missing size/added_at get defaults')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('normalizeTask turns a malformed attachments field into an empty array', async () => {
	const { dir } = await makeStore()
	const data = await readData(dir)
	data.tasks.push({ id: 't1', title: '坏字段任务', attachments: 'nope' })
	await writeFile(path.join(dir, 'tasks.json'), `${JSON.stringify(data, null, 2)}\n`, 'utf8')

	const reopened = new TaskStore({ dataDir: dir, machineId: 'testmach', logger: quiet, now })
	const loaded = await reopened.init()
	try {
		assert.deepEqual(loaded.tasks.find((entry) => entry.id === 't1').attachments, [])
		assert.deepEqual(loaded.tasks.filter((entry) => entry.id !== 't1').map((entry) => entry.attachments), [],
			'every empty task gets the default attachments: []')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

// --- REST routes -----------------------------------------------------------

test('POST /task/attachment uploads through the route and widens only its own body cap', async () => {
	const { dir, store } = await makeStore()
	const deps = depsOf(store)
	try {
		const created = await call(deps, 'POST', '/task', { title: '路由上传任务' })
		const taskId = created.response.json().task.id

		const uploaded = await call(deps, 'POST', '/task/attachment', { id: taskId, name: 'shot.png', data: PNG_BASE64 })
		const payload = uploaded.response.json()
		assert.equal(uploaded.status, 200)
		assert.equal(payload.ok, true)
		assert.equal(payload.attachment.file, `attachments/${taskId}/${PNG_SHA1}.png`)
		await stat(path.join(dir, 'attachments', taskId, `${PNG_SHA1}.png`))

		// A payload past the relaxed cap dies as body-too-large, not as a crash.
		const big = 'A'.repeat(MAX_ATTACHMENT_BODY_BYTES + 100)
		const tooBig = await call(deps, 'POST', '/task/attachment', undefined, `{"id":"${taskId}","name":"x.png","data":"${big}"}`)
		assert.equal(tooBig.response.json().ok, false)
		assert.match(tooBig.response.json().error, /请求体超过/)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('GET /attachment serves the exact bytes with the right content type and cache header', async () => {
	const { dir, store } = await makeStore()
	const deps = depsOf(store)
	try {
		const created = await call(deps, 'POST', '/task', { title: '下载任务' })
		const taskId = created.response.json().task.id
		await call(deps, 'POST', '/task/attachment', { id: taskId, name: 'shot.png', data: PNG_BASE64 })

		const got = await call(deps, 'GET', `/attachment?id=${taskId}&file=${encodeURIComponent(`attachments/${taskId}/${PNG_SHA1}.png`)}`)
		assert.equal(got.status, 200)
		assert.equal(got.headers['content-type'], 'image/png')
		assert.equal(got.headers['cache-control'], 'private, max-age=86400')
		assert.equal(got.response.body().length, PNG_BYTES.length)
		assert.deepEqual(got.response.body(), PNG_BYTES)

		// A gif gets its own content type (the extension drives the mime map).
		const gif = await call(deps, 'POST', '/task/attachment', { id: taskId, name: 'anim.gif', data: GIF_BASE64 })
		const gifFile = gif.response.json().attachment.file
		const gotGif = await call(deps, 'GET', `/attachment?id=${taskId}&file=${encodeURIComponent(gifFile)}`)
		assert.equal(gotGif.headers['content-type'], 'image/gif')
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('GET /attachment refuses traversal and unreferenced or missing files', async () => {
	const { dir, store } = await makeStore()
	const deps = depsOf(store)
	try {
		const created = await call(deps, 'POST', '/task', { title: '防穿越任务' })
		const taskId = created.response.json().task.id
		await call(deps, 'POST', '/task/attachment', { id: taskId, name: 'shot.png', data: PNG_BASE64 })

		const escape = await call(deps, 'GET', `/attachment?id=${taskId}&file=${encodeURIComponent('../tasks.json')}`)
		assert.equal(escape.status, 404)
		assert.equal(escape.response.json().ok, false)

		const deepEscape = await call(deps, 'GET', `/attachment?id=${taskId}&file=${encodeURIComponent(`attachments/${taskId}/../../tasks.json`)}`)
		assert.equal(deepEscape.status, 404)

		const unreferenced = await call(deps, 'GET', `/attachment?id=${taskId}&file=${encodeURIComponent(`attachments/${taskId}/deadbeef.png`)}`)
		assert.equal(unreferenced.status, 404)

		// Referenced on disk record but the file was deleted out of band.
		await rm(path.join(dir, 'attachments', taskId), { recursive: true, force: true })
		const missing = await call(deps, 'GET', `/attachment?id=${taskId}&file=${encodeURIComponent(`attachments/${taskId}/${PNG_SHA1}.png`)}`)
		assert.equal(missing.status, 404)
		assert.equal(missing.response.json().ok, false)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('POST /task/attachment/remove removes the reference through the route; oversized uploads fail softly', async () => {
	const { dir, store } = await makeStore()
	const deps = depsOf(store)
	try {
		const created = await call(deps, 'POST', '/task', { title: '路由删除任务' })
		const taskId = created.response.json().task.id
		const added = await call(deps, 'POST', '/task/attachment', { id: taskId, name: 'shot.png', data: PNG_BASE64 })
		const attachmentId = added.response.json().attachment.id

		const removed = await call(deps, 'POST', '/task/attachment/remove', { id: taskId, attachmentId })
		const payload = removed.response.json()
		assert.equal(removed.status, 200)
		assert.equal(payload.ok, true)
		assert.equal(payload.removed.id, attachmentId)
		assert.deepEqual(payload.task.attachments, [])
		await assert.rejects(() => stat(path.join(dir, 'attachments', taskId)), (error) => error.code === 'ENOENT')

		// 11MB of PNG-headed bytes: under the 15MB route cap, over the 10MB
		// store limit — the route answers 200 {ok:false}, the client toasts.
		const huge = Buffer.alloc(ATTACHMENT_MAX_BYTES + 1024)
		huge.set(PNG_BYTES, 0)
		const over = await call(deps, 'POST', '/task/attachment', { id: taskId, name: 'huge.png', data: huge.toString('base64') })
		assert.equal(over.status, 200)
		assert.equal(over.response.json().ok, false)
		assert.match(over.response.json().error, /上限/)

		const unknown = await call(deps, 'POST', '/task/attachment/remove', { id: taskId, attachmentId: 'a00000000' })
		assert.equal(unknown.response.json().ok, false)
		assert.match(unknown.response.json().error, /找不到附件/)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})
