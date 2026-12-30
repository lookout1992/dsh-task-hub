/**
 * Project creation, the experience-template library, local suggestions, and the
 * atomic bootstrap (`project` + starter tasks in one write).
 *
 * The REST routes are exercised through the real request handler with a fake
 * HTTP pair, so no server is started and nothing leaves the temp directory.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import { TaskStore } from '../lib/store.js'
import { handleApiRequest } from '../lib/api.js'
import { TEMPLATE_SEEDS, TemplateStore, allocateDays, buildSuggestions, dueAfterDays, normalizeHistoryTitle, templatesPath } from '../lib/projects.js'

const quiet = { info() {}, warn() {}, error() {} }
const now = () => new Date(2026, 10, 27, 10, 0, 0)

/** Fresh store + template library in one temp dir. @returns {Promise<{dir: string, store: TaskStore, templates: TemplateStore}>} */
async function makeWorld() {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-proj-'))
	const store = new TaskStore({ dataDir: dir, machineId: 'testmach', logger: quiet, now })
	await store.init()
	// No seed projects: add the three neutral projects the route tests refer to.
	await store.projects('add', { name: '工作/alpha', kind: 'company-project' })
	await store.projects('add', { name: '工作/beta', kind: 'company-project' })
	await store.projects('add', { name: '个人/杂项', kind: 'personal' })
	const templates = new TemplateStore({ dataDir: dir, logger: quiet, now })
	return { dir, store, templates }
}

/** A minimal IncomingMessage over a JSON body. @param {{method?: string, url?: string, body?: object}} options - request. @returns {Readable} */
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
	await handleApiRequest({ ...deps, logger: quiet, now }, makeRequest({ method, url: `/api/local/task-hub${route}`, body }), response)
	return { status: response.status, body: response.json() }
}

test('the template library seeds three templates once and never overwrites user edits', async () => {
	const { dir, templates } = await makeWorld()
	const seeded = await templates.list()
	assert.equal(seeded.length, TEMPLATE_SEEDS.length)
	assert.deepEqual(seeded.map((template) => template.name), ['软件项目版本流', '报销杂事', '个人小工具'])
	assert.deepEqual(seeded.map((template) => template.kind), ['company-project', 'company-misc', 'personal'])
	assert.equal(seeded[0].items.length, 5)
	assert.equal(seeded[0].items[0].default_priority, 'P0')
	const raw = JSON.parse(await readFile(templatesPath(dir), 'utf8'))
	assert.equal(raw.meta.schema, 1)

	// A user edit is preserved: a second store instance must not re-seed.
	const edited = { meta: { schema: 1 }, templates: [{ id: 'tplX', name: '我的模板', kind: 'personal', items: [{ title: '只做一件事' }] }] }
	await writeFile(templatesPath(dir), JSON.stringify(edited), 'utf8')
	const reopened = new TemplateStore({ dataDir: dir, logger: quiet, now })
	const after = await reopened.list()
	assert.equal(after.length, 1)
	assert.equal(after[0].name, '我的模板')
	assert.equal(after[0].items[0].title, '只做一件事')
	await rm(dir, { recursive: true, force: true })
})

test('suggestions combine templates and history, deduped and ranked, minus the project’s own tasks', () => {
	const templates = [
		{ id: 'tplA', name: 'A', kind: 'company-project', items: [{ title: '开题包', default_priority: 'P0', typical_days: 2 }, { title: '编码前检查', default_priority: 'P0', typical_days: 1 }] },
		{ id: 'tplB', name: 'B', kind: 'personal', items: [{ title: '个人专属', default_priority: 'P2', typical_days: null }] },
	]
	const projects = [
		{ id: 'p1', name: '工作/alpha', kind: 'company-project' },
		{ id: 'p2', name: '工作/beta', kind: 'company-project' },
		{ id: 'p8', name: '个人开发', kind: 'personal' },
	]
	const tasks = [
		{ title: '出 timing 报告', priority: 'P0', projects: ['p1'] },
		{ title: '出 timing 报告', priority: 'P1', projects: ['p2'] },
		{ title: '出 timing 报告', priority: 'P0', projects: ['p1'] },
		{ title: '发布交接', priority: 'P1', projects: ['p2'] },
		{ title: '个人杂项', priority: 'P2', projects: ['p8'] },
		{ title: '开题包', priority: 'P0', projects: ['p1'] },
		{ title: '无项目任务', priority: 'P0', projects: [] },
	]
	const { items } = buildSuggestions({ templates, tasks, projects, kind: 'company-project' })
	const titles = items.map((item) => item.title)
	// Template items first, kind-filtered.
	assert.equal(titles[0], '开题包')
	assert.equal(titles[1], '编码前检查')
	// History follows, most frequent first, with the most common priority.
	assert.equal(titles[2], '出 timing 报告')
	assert.equal(items[2].priority, 'P0')
	assert.equal(items[2].sourceRef, 'history:3')
	assert.equal(titles[3], '发布交接')
	assert.equal(items[3].sourceRef, 'history:1')
	// Cross-kind and project-less tasks never appear; template duplicates are deduped.
	assert.equal(titles.includes('个人杂项'), false)
	assert.equal(titles.includes('无项目任务'), false)
	assert.equal(titles.filter((title) => title === '开题包').length, 1)

	// Existing tasks of the named project are not suggested again.
	const { items: excluding } = buildSuggestions({ templates, tasks, projects, kind: 'company-project', projectName: '工作/alpha' })
	assert.equal(excluding.some((item) => item.title === '开题包'), false)
	assert.equal(excluding.some((item) => item.title === '出 timing 报告'), false)
	assert.equal(excluding.some((item) => item.title === '编码前检查'), true)

	// No kind filter → template items from every kind, history across all projects.
	const { items: all } = buildSuggestions({ templates, tasks, projects })
	assert.equal(all.some((item) => item.title === '个人专属'), true)
	assert.equal(all.some((item) => item.title === '个人杂项'), true)

	// History cap.
	const { items: capped } = buildSuggestions({ templates: [], tasks, projects, kind: 'company-project', limit: 1 })
	assert.deepEqual(capped.map((item) => item.title), ['出 timing 报告'])
})

test('history suggestions drop junk titles and normalize duplicates', () => {
	const projects = [{ id: 'p1', name: '工作/alpha', kind: 'company-project' }]
	const longTitle = `${'long filler sentence repeated, and repeated again'.repeat(4)}…`
	const tasks = [
		{ title: '![[企业微信截图_17934160141667 1.png]]', priority: 'P1', projects: ['p1'] },
		{ title: '/export/sim/projectx/BA/simhost/TOP_TB/ams/config_ams/netlist', priority: 'P1', projects: ['p1'] },
		{ title: 'D:\\work\\alpha\\netlist.v', priority: 'P1', projects: ['p1'] },
		{ title: longTitle, priority: 'P1', projects: ['p1'] },
		{ title: '123', priority: 'P1', projects: ['p1'] },
		{ title: '——', priority: 'P1', projects: ['p1'] },
		{ title: '出 timing 报告', priority: 'P0', projects: ['p1'] },
		{ title: '1. 出 timing 报告：', priority: 'P0', projects: ['p1'] },
		{ title: '2、出  timing  报告', priority: 'P1', projects: ['p1'] },
		{ title: '发布交接\n第二行补充说明', priority: 'P1', projects: ['p1'] },
	]
	const { items } = buildSuggestions({ templates: [], tasks, projects, kind: 'company-project' })
	const titles = items.map((item) => item.title)
	// Junk never becomes a suggestion.
	assert.equal(titles.some((title) => title.includes('企业微信截图')), false, 'image embed is dropped')
	assert.equal(titles.some((title) => title.includes('/export/')), false, 'POSIX path is dropped')
	assert.equal(titles.some((title) => title.includes('D:\\work')), false, 'Windows path is dropped')
	assert.equal(titles.some((title) => title.length > 60), false, 'over-long paragraph is dropped')
	assert.equal(titles.includes('123') || titles.includes('——'), false, 'pure digits/punctuation are dropped')
	// Numbering/colon/whitespace normalization merges three spellings into one.
	assert.deepEqual(titles.filter((title) => title.includes('timing 报告')), ['出 timing 报告'])
	const timing = items.find((item) => item.title === '出 timing 报告')
	assert.equal(timing.sourceRef, 'history:3', 'the three spellings accumulate one frequency')
	assert.equal(timing.priority, 'P0', 'the most common priority wins')
	assert.equal(timing.typicalDays, null)
	// Only the first line of a multi-line entry is kept.
	assert.equal(titles.includes('发布交接'), true)
	assert.equal(items.length, 2)
})

test('history titles lose their project-code prefix and merge by it', () => {
	const projects = [{ id: 'p1', name: '工作/alpha', kind: 'company-project' }]
	const tasks = [
		{ title: 'a100 foo', priority: 'P1', projects: ['p1'] },
		{ title: 'b200 foo', priority: 'P0', projects: ['p1'] },
		{ title: 'foo', priority: 'P1', projects: ['p1'] },
		{ title: 'c300x，状态机', priority: 'P1', projects: ['p1'] },
		{ title: 'a100', priority: 'P2', projects: ['p1'] },
	]
	const { items } = buildSuggestions({ templates: [], tasks, projects, kind: 'company-project' })
	const foo = items.find((item) => item.title === 'foo')
	assert.ok(foo, 'the prefix is stripped from the merged title')
	assert.equal(foo.sourceRef, 'history:3', 'a100 foo + b200 foo + foo accumulate')
	assert.equal(foo.priority, 'P1', 'the most common priority wins')
	assert.equal(items.some((item) => item.title === 'a100 foo' || item.title === 'b200 foo'), false)
	assert.equal(items.some((item) => item.title === '状态机'), true)
	// A title that is ONLY a project code keeps its original text.
	assert.equal(items.some((item) => item.title === 'a100'), true)
	assert.equal(normalizeHistoryTitle('a100'), 'a100')
	assert.equal(normalizeHistoryTitle('c300x：'), 'c300x')
	// A digitless leading word is NOT a project code and stays untouched.
	assert.equal(normalizeHistoryTitle('alpha foo'), 'alpha foo')
	// Any digit-bearing ASCII code with a separator is treated as a prefix.
	assert.equal(normalizeHistoryTitle('3320 foo'), 'foo')
})

test('a deadline scales every suggestion so the durations fit the window', () => {
	const now = () => new Date(2026, 10, 27, 10, 0, 0)
	const projects = [{ id: 'p1', name: '工作/alpha', kind: 'company-project' }]
	const templates = [{
		id: 'tpl1',
		name: 'A',
		kind: 'company-project',
		items: [
			{ title: '开题包', default_priority: 'P0', typical_days: 3 },
			{ title: '编码前检查', default_priority: 'P0', typical_days: 2 },
			{ title: '终检 signoff', default_priority: 'P1', typical_days: 5 },
		],
	}]
	const tasks = [
		{ title: '历史项一', priority: 'P1', projects: ['p1'] },
		{ title: '历史项二', priority: 'P1', projects: ['p1'] },
	]
	// 21 days from "now" (2026-11-27 10:00).
	const deadline = '2026-12-18T10:00:00+08:00'
	const scaled = buildSuggestions({ templates, tasks, projects, kind: 'company-project', deadline, now })
	assert.equal(scaled.windowDays, 21)
	assert.equal(scaled.scale, 21 / (3 + 2 + 5 + 2 + 2), 'k = window / sum(typicalDays)')
	assert.equal(scaled.items.reduce((sum, item) => sum + item.scaledDays, 0), 21, 'the durations add up to the window')
	assert.deepEqual(scaled.items.map((item) => item.typicalDays), [3, 2, 5, null, null], 'the original typicalDays is preserved')
	for (const item of scaled.items) {
		assert.equal(Number.isInteger(item.scaledDays), true)
		assert.ok(item.scaledDays >= 1, 'every item keeps at least one day')
	}
	// Each value follows round(typicalDays * k) except the last item, which absorbs
	// the rounding error so the total hits the window exactly.
	const expected = scaled.items.map((item) => Math.max(1, Math.round((item.typicalDays ?? 2) * scaled.scale)))
	assert.deepEqual(scaled.items.map((item) => item.scaledDays).slice(0, -1), expected.slice(0, -1))
	assert.equal(scaled.items.at(-1).scaledDays, expected.at(-1) + (21 - expected.reduce((sum, value) => sum + value, 0)))

	// Without a deadline nothing is scaled.
	const plain = buildSuggestions({ templates, tasks, projects, kind: 'company-project', now })
	assert.equal(plain.windowDays, null)
	assert.equal(plain.scale, null)
	assert.deepEqual(plain.items.map((item) => item.scaledDays), [3, 2, 5, null, null], 'scaledDays mirrors typicalDays')
})

test('a window shorter than one day per item is compressed proportionally', () => {
	const now = () => new Date(2026, 10, 27, 10, 0, 0)
	const projects = [{ id: 'p1', name: '工作/alpha', kind: 'company-project' }]
	const templates = [{
		id: 'tpl1',
		name: 'A',
		kind: 'company-project',
		items: [
			{ title: '任务一', default_priority: 'P1', typical_days: 5 },
			{ title: '任务二', default_priority: 'P1', typical_days: 5 },
			{ title: '任务三', default_priority: 'P1', typical_days: 5 },
			{ title: '任务四', default_priority: 'P1', typical_days: 5 },
		],
	}]
	// Three days of window for four items: the one-day minimum cannot hold.
	const scaled = buildSuggestions({
		templates,
		tasks: [],
		projects,
		kind: 'company-project',
		deadline: '2026-11-30T10:00:00+08:00',
		now,
	})
	assert.equal(scaled.windowDays, 3)
	assert.equal(scaled.items.reduce((sum, item) => sum + item.scaledDays, 0), 3)
	assert.equal(scaled.items.every((item) => item.scaledDays >= 0), true)
	assert.equal(scaled.items.some((item) => item.scaledDays === 0), true, 'some items get compressed to zero')
	// `allocateDays` always hits the window exactly and respects the 1-day floor.
	assert.deepEqual(allocateDays([5, 5, 5, 5], 4), [1, 1, 1, 1])
	assert.deepEqual(allocateDays([3, 2, 5], 10), [3, 2, 5])
	assert.equal(allocateDays([1, 1, 1], 21).reduce((sum, value) => sum + value, 0), 21)
	assert.equal(allocateDays([2, 3, 5, 7], 17).reduce((sum, value) => sum + value, 0), 17)
})

test('history suggestions are capped at 8 after the templates', () => {
	const projects = [{ id: 'p1', name: '工作/alpha', kind: 'company-project' }]
	const templates = [{ id: 'tplA', name: 'A', kind: 'company-project', items: [{ title: '模板项', default_priority: 'P1', typical_days: 1 }] }]
	const tasks = Array.from({ length: 20 }, (_, index) => ({
		title: `历史任务 ${String(index + 1).padStart(2, '0')}`,
		priority: 'P1',
		projects: ['p1'],
	}))
	const { items } = buildSuggestions({ templates, tasks, projects, kind: 'company-project' })
	assert.equal(items.length, 9, 'one template item + eight history items')
	assert.equal(items[0].title, '模板项')
	assert.equal(items.filter((item) => item.sourceRef.startsWith('history:')).length, 8)
	// An explicit lower limit still wins.
	assert.equal(buildSuggestions({ templates, tasks, projects, kind: 'company-project', limit: 3 }).items.length, 4)
})

test('the named project’s own tasks are excluded from its suggestions', () => {
	const projects = [{ id: 'p1', name: '工作/alpha', kind: 'company-project' }]
	const tasks = [
		{ title: '1. 出 timing 报告：', priority: 'P0', projects: ['p1'] },
		{ title: '发布交接', priority: 'P1', projects: ['p1'] },
	]
	const { items } = buildSuggestions({ templates: [], tasks, projects, kind: 'company-project', projectName: '工作/alpha' })
	assert.deepEqual(items, [], 'normalized titles match the project’s existing tasks')
})

test('dueAfterDays lands on 18:00 of the target day', () => {
	assert.equal(dueAfterDays(3, now), '2026-11-30T18:00+08:00')
	assert.equal(dueAfterDays(0, now), '2026-11-27T18:00+08:00')
	assert.equal(dueAfterDays(undefined, now), null)
	assert.equal(dueAfterDays('2', now), '2026-11-29T18:00+08:00')
})

test('bootstrapProject creates the project and every task in one atomic write', async () => {
	const { dir, store } = await makeWorld()
	const before = (await readdir(path.join(dir, 'backups'))).length
	const result = await store.bootstrapProject({
		project: { name: '工作/beta/BA', kind: 'company-project', templateSource: 'tpl1' },
		items: [
			{ title: '开题包 + 基线指纹', priority: 'P0', due: dueAfterDays(3, now) },
			{ title: '编码前检查', priority: 'P0' },
			{ title: '终检 signoff', priority: 'P1', assignee: '李四', watch: true },
		],
		sourceRef: 'bootstrap',
	})
	assert.equal(result.project.name, '工作/beta/BA')
	assert.equal(result.project.kind, 'company-project')
	assert.equal(result.project.template_source, 'tpl1')
	assert.equal(result.tasks.length, 3)
	assert.deepEqual(result.tasks.map((task) => task.id), ['t1', 't2', 't3'])
	assert.deepEqual(result.tasks.map((task) => task.projects[0]), [result.project.id, result.project.id, result.project.id])
	assert.equal(result.tasks[0].due, '2026-11-30T18:00+08:00')
	assert.equal(result.tasks[1].due, null)
	assert.equal(result.tasks[2].assignee, '李四')
	assert.equal(result.tasks[2].watch, true)
	assert.equal(result.tasks[0].source.ref, 'bootstrap')

	// Everything is on disk in the same snapshot: project + tasks reload together.
	const reopened = new TaskStore({ dataDir: dir, machineId: 'testmach', logger: quiet, now })
	const reloaded = await reopened.init()
	assert.equal(reloaded.projects.some((project) => project.name === '工作/beta/BA'), true)
	assert.equal(reloaded.tasks.length, 3)
	assert.equal((await readdir(path.join(dir, 'backups'))).length, before)
	await rm(dir, { recursive: true, force: true })
})

test('a failing bootstrap item writes nothing at all', async () => {
	const { dir, store } = await makeWorld()
	const file = path.join(dir, 'tasks.json')
	const before = await readFile(file, 'utf8')
	await assert.rejects(
		() => store.bootstrapProject({ project: { name: '工作/gamma/BA' }, items: [{ title: '正常' }, { title: '   ' }] }),
		/title/,
	)
	assert.equal(await readFile(file, 'utf8'), before, 'the data file is byte-identical')
	assert.equal(store.read().projects.some((project) => project.name === '工作/gamma/BA'), false)
	assert.equal((await store.read()).tasks.length, 0)

	// A duplicate project name fails the same way.
	await assert.rejects(
		() => store.bootstrapProject({ project: { name: '工作/alpha' } }),
		/已存在/,
	)
	assert.equal(await readFile(file, 'utf8'), before)
	await rm(dir, { recursive: true, force: true })
})

test('POST /projects creates one project and returns it', async () => {
	const { dir, store, templates } = await makeWorld()
	const deps = { store, templates, patrol: { run: async () => ({ alerts: [] }), state: () => ({}) } }
	const response = await call(deps, 'POST', '/projects', {
		name: '工作/新项目',
		kind: 'company-project',
		deadline: '2027-03-01',
		notes: '新项目',
		templateSource: 'tpl1',
	})
	assert.equal(response.status, 200)
	assert.equal(response.body.ok, true)
	assert.equal(response.body.project.name, '工作/新项目')
	assert.equal(response.body.project.order, 3)
	assert.equal(response.body.project.deadline, '2027-03-01')
	assert.equal(response.body.project.template_source, 'tpl1')

	const duplicate = await call(deps, 'POST', '/projects', { name: '工作/新项目' })
	assert.equal(duplicate.body.ok, false)
	assert.match(duplicate.body.error, /已存在/)
	const wrongMethod = await call(deps, 'GET', '/projects')
	assert.equal(wrongMethod.status, 405)
	await rm(dir, { recursive: true, force: true })
})

test('POST /projects honours an explicit order', async () => {
	const { dir, store, templates } = await makeWorld()
	const deps = { store, templates, patrol: { run: async () => ({ alerts: [] }), state: () => ({}) } }
	try {
		const inserted = await call(deps, 'POST', '/projects', { name: '工作/delta/BA', order: 2 })
		assert.equal(inserted.body.ok, true)
		assert.equal(inserted.body.project.order, 2)
		const state = await call(deps, 'GET', '/state')
		const order = state.body.projects.map((project) => project.order)
		assert.deepEqual(order, [...order].sort((a, b) => a - b), 'the list stays ordered by (order, id)')
		assert.equal(state.body.projects.find((project) => project.name === '工作/delta/BA').order, 2)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('POST /projects/update patches name/kind/deadline/notes/status', async () => {
	const { dir, store, templates } = await makeWorld()
	const deps = { store, templates, patrol: { run: async () => ({ alerts: [] }), state: () => ({}) } }
	try {
		const renamed = await call(deps, 'POST', '/projects/update', { id: 'p1', name: '  工作/alpha-改  ' })
		assert.equal(renamed.status, 200)
		assert.equal(renamed.body.ok, true)
		assert.equal(renamed.body.project.name, '工作/alpha-改', 'the name is trimmed')
		assert.equal(Array.isArray(renamed.body.projects), true)
		assert.equal(renamed.body.projects.length, store.read().projects.length, 'the full ordered list comes back')

		// A name already used by another project is refused.
		const clash = await call(deps, 'POST', '/projects/update', { id: 'p1', name: '工作/beta' })
		assert.equal(clash.body.ok, false)
		assert.match(clash.body.error, /已存在/)

		const cleared = await call(deps, 'POST', '/projects/update', { id: 'p2', deadline: null, notes: '改备注' })
		assert.equal(cleared.body.ok, true)
		assert.equal(cleared.body.project.deadline, null, 'deadline: null clears it')
		assert.equal(cleared.body.project.notes, '改备注')

		const archived = await call(deps, 'POST', '/projects/update', { id: 'p3', status: 'archived' })
		assert.equal(archived.body.ok, true)
		assert.equal(archived.body.project.status, 'archived')
		const badStatus = await call(deps, 'POST', '/projects/update', { id: 'p3', status: 'deleted' })
		assert.equal(badStatus.body.ok, false)
		assert.match(badStatus.body.error, /状态/)

		const missing = await call(deps, 'POST', '/projects/update', { id: 'p999', name: 'x' })
		assert.equal(missing.body.ok, false)
		assert.match(missing.body.error, /找不到/)
		const noId = await call(deps, 'POST', '/projects/update', { name: 'x' })
		assert.equal(noId.body.ok, false)
		const wrongMethod = await call(deps, 'GET', '/projects/update')
		assert.equal(wrongMethod.status, 405)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('GET /projects/suggestions serves template + history items', async () => {
	const { dir, store, templates } = await makeWorld()
	const deps = { store, templates, patrol: { run: async () => ({ alerts: [] }), state: () => ({}) } }
	const response = await call(deps, 'GET', '/projects/suggestions?kind=company-project&name=工作/alpha')
	assert.equal(response.status, 200)
	assert.equal(response.body.ok, true)
	assert.ok(response.body.items.length >= 5)
	assert.equal(response.body.items[0].sourceRef.startsWith('template:'), true)
	assert.equal(response.body.windowDays, null, 'no deadline → no window')
	assert.equal(response.body.scale, null)
	for (const item of response.body.items) {
		assert.equal(typeof item.title, 'string')
		assert.ok(['P0', 'P1', 'P2'].includes(item.priority))
		assert.ok(item.typicalDays === null || typeof item.typicalDays === 'number')
		assert.equal(item.scaledDays, item.typicalDays, 'without a deadline scaledDays mirrors typicalDays')
		assert.equal(typeof item.sourceRef, 'string')
	}

	// With a deadline the durations are scaled into the window.
	const withDeadline = await call(deps, 'GET', `/projects/suggestions?kind=company-project&deadline=${encodeURIComponent('2026-12-18T10:00:00+08:00')}`)
	assert.equal(withDeadline.body.ok, true)
	assert.equal(withDeadline.body.windowDays, 21)
	assert.ok(withDeadline.body.scale > 0)
	assert.equal(
		withDeadline.body.items.reduce((sum, item) => sum + item.scaledDays, 0),
		21,
		'the scaled durations add up to the window',
	)
	assert.equal(withDeadline.body.items.every((item) => Number.isInteger(item.scaledDays)), true)
	// An unparsable deadline is ignored rather than failing the request.
	const bogus = await call(deps, 'GET', '/projects/suggestions?kind=company-project&deadline=不是时间')
	assert.equal(bogus.body.ok, true)
	assert.equal(bogus.body.windowDays, null)

	const personal = await call(deps, 'GET', '/projects/suggestions?kind=personal')
	assert.deepEqual(personal.body.items.map((item) => item.title), ['明确需求与验收标准', '最小可用版本', '使用说明 + 交付'])

	const noTemplates = await call({ store, patrol: deps.patrol }, 'GET', '/projects/suggestions')
	assert.equal(noTemplates.body.ok, false)
	assert.equal(noTemplates.body.error, 'templates-unavailable')
	await rm(dir, { recursive: true, force: true })
})

test('POST /projects/bootstrap creates the project and tasks, deriving due from typicalDays', async () => {
	const { dir, store, templates } = await makeWorld()
	const deps = { store, templates, patrol: { run: async () => ({ alerts: [] }), state: () => ({}) } }
	const response = await call(deps, 'POST', '/projects/bootstrap', {
		project: { name: '工作/beta/BA', kind: 'company-project', templateSource: 'tpl1' },
		items: [
			{ title: '开题包 + 基线指纹', priority: 'P0', typicalDays: 3 },
			{ title: '编码前检查', priority: 'P0' },
			{ title: '终检 signoff', priority: 'P1', due: '2026-12-15T18:00+08:00' },
		],
	})
	assert.equal(response.status, 200)
	assert.equal(response.body.ok, true)
	assert.equal(response.body.project.name, '工作/beta/BA')
	assert.equal(response.body.tasks.length, 3)
	assert.equal(response.body.tasks[0].due, '2026-11-30T18:00+08:00', 'today + typicalDays at 18:00')
	assert.equal(response.body.tasks[1].due, null)
	assert.equal(response.body.tasks[2].due, '2026-12-15T18:00+08:00', 'explicit due wins')
	const newProjectId = response.body.project.id
	assert.deepEqual(response.body.tasks.map((task) => task.projects), [[newProjectId], [newProjectId], [newProjectId]])

	const state = await call(deps, 'GET', '/state')
	assert.equal(state.body.projects.some((project) => project.name === '工作/beta/BA'), true)
	assert.equal(state.body.tasks.length, 3)

	const wrongMethod = await call(deps, 'GET', '/projects/bootstrap')
	assert.equal(wrongMethod.status, 405)
	await rm(dir, { recursive: true, force: true })
})
