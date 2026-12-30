/**
 * TaskStore: atomic write, daily snapshot, crash residue, corrupt target
 * recovery, and the mtime merge between two writers (two machines).
 *
 * Every test uses its own directory under `os.tmpdir()`; no real NAS data is
 * ever touched.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { TaskStore, machineId, seedState, isOpenTask, compareTasks } from '../lib/store.js'
import { toLocalIso } from '../lib/timeparse.js'

const quiet = { info() {}, warn() {}, error() {} }
const now = () => new Date(2026, 10, 27, 10, 0, 0) // Friday 2026-11-27 10:00 local

/** Fresh store in a fresh temp directory with one neutral seed project.
 * @param {object} [options] - store overrides.
 * @returns {Promise<{dir: string, store: TaskStore}>} */
async function makeStore(options = {}) {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-test-'))
	const store = new TaskStore({
		dataDir: dir,
		machineId: 'testmach',
		backupKeepDays: 30,
		logger: quiet,
		now,
		...options,
	})
	await store.init()
	// The open-source store ships NO seed projects; tests add one neutral
	// project so task inference has a default home.
	await store.projects('add', { name: '工作/alpha', kind: 'company-project' })
	return { dir, store }
}

/** Read the data file as JSON. @param {string} dir - data directory. @returns {Promise<object>} */
async function readData(dir) {
	return JSON.parse(await readFile(path.join(dir, 'tasks.json'), 'utf8'))
}

test('init writes an empty seed state (no built-in projects) and tasks.json', async () => {	const { dir, store } = await newStoreForSeedTest()
	const data = await readData(dir)
	assert.equal(data.meta.schema, 1)
	assert.equal(data.meta.updated_by, 'testmach')
	assert.deepEqual(data.tasks, [])
	assert.deepEqual(data.projects, [], 'a fresh store ships without any project')
	assert.equal(store.read().tasks.length, 0)
	await rm(dir, { recursive: true, force: true })
})

/** A raw store without the makeStore seed project, for seed-state assertions. */
async function newStoreForSeedTest() {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-test-'))
	const store = new TaskStore({ dataDir: dir, machineId: 'testmach', logger: quiet, now })
	await store.init()
	return { dir, store }
}

test('init writes a daily snapshot named date@machine without leaving a tmp file', async () => {
	const { dir } = await makeStore()
	assert.deepEqual((await readdir(dir)).sort(), ['backups', 'tasks.json'])
	const backups = await readdir(path.join(dir, 'backups'))
	assert.equal(backups.length, 1)
	assert.match(backups[0], /^2026-11-27@testmach$/)
	const snapshot = JSON.parse(await readFile(path.join(dir, 'backups', backups[0], 'tasks.json'), 'utf8'))
	assert.equal(snapshot.meta.schema, 1)
	await rm(dir, { recursive: true, force: true })
})

test('addTask writes atomically: tmp → copyFile → unlink', async () => {
	const { dir, store } = await makeStore()
	const { task, conflict } = await store.addTask({ title: '给alpha出timing总结报告', due: '周五18点' })
	assert.equal(task.id, 't1')
	assert.equal(conflict, false)
	assert.deepEqual((await readdir(dir)).filter((name) => name.endsWith('.tmp')), [])
	const data = await readData(dir)
	assert.equal(data.tasks.length, 1)
	assert.equal(data.tasks[0].title, '给alpha出timing总结报告')
	assert.equal(data.meta.seq, 1)
	// Without an explicit projects argument the task falls back to the first project.
	assert.deepEqual(data.tasks[0].projects, ['p1'])
	assert.equal(data.tasks[0].due, toLocalIso(new Date(2026, 10, 27, 18, 0)))
	assert.equal(data.tasks[0].remind_at, toLocalIso(new Date(2026, 10, 27, 17, 0)))
	await rm(dir, { recursive: true, force: true })
})

test('a crashed write leaving tasks.json.tmp is cleaned up and the data file stays authoritative', async () => {
	const { dir, store } = await makeStore()
	await store.addTask({ title: '任务一' })
	const tmp = path.join(dir, 'tasks.json.tmp')
	await writeFile(tmp, '{"meta":{"schema":1,"seq":9},"projects":[],"tasks":[{"id":"t99"', 'utf8')

	const reopened = new TaskStore({ dataDir: dir, machineId: 'testmach', logger: quiet, now })
	const data = await reopened.init()
	assert.equal(data.tasks.length, 1)
	assert.equal(data.tasks[0].title, '任务一')
	assert.equal((await readdir(dir)).includes('tasks.json.tmp'), false)
	assert.equal((await readData(dir)).tasks.length, 1)
	await rm(dir, { recursive: true, force: true })
})

test('a corrupt tasks.json is preserved and the newest snapshot is restored in place', async () => {
	const { dir, store } = await makeStore()
	await store.addTask({ title: '会被快照保住的报告任务', priority: 'P0' })
	const before = await readData(dir)
	assert.equal(before.tasks.length, 1)

	await writeFile(path.join(dir, 'tasks.json'), '{ this is not json', 'utf8')
	const reopened = new TaskStore({ dataDir: dir, machineId: 'testmach', logger: quiet, now })
	const data = await reopened.init()

	assert.equal(data.tasks.length, 1)
	assert.equal(data.tasks[0].title, '会被快照保住的报告任务')
	const recovery = reopened.recovery
	assert.notEqual(recovery, null)
	assert.equal(recovery.reason, 'corrupt-target')
	assert.match(recovery.preserved, /tasks\.json\.corrupt-/)
	assert.match(recovery.restored_from, /backups[\\/]2026-11-27@testmach[\\/]tasks\.json$/)

	// The corrupt bytes are kept for forensics, and the live file is valid again.
	const corrupt = await readFile(recovery.preserved, 'utf8')
	assert.equal(corrupt, '{ this is not json')
	assert.equal((await readData(dir)).tasks.length, 1)
	await rm(dir, { recursive: true, force: true })
})

test('a second writer detects the external mtime change, reloads, and keeps both tasks', async () => {
	const { dir } = await makeStore()
	const machineA = new TaskStore({ dataDir: dir, machineId: 'machinea', logger: quiet, now })
	const machineB = new TaskStore({ dataDir: dir, machineId: 'machineb', logger: quiet, now })
	await machineA.init()
	await machineB.init()
	const mtimeBefore = (await stat(path.join(dir, 'tasks.json'))).mtimeMs

	const first = await machineA.addTask({ title: 'A 机任务' })
	assert.equal(first.conflict, false)

	// Force a distinguishable mtime (FAT/NAS clocks can be coarse).
	await writeFile(path.join(dir, 'tasks.json'), JSON.stringify(JSON.parse(await readFile(path.join(dir, 'tasks.json'), 'utf8')), null, 2), 'utf8')
	const second = await machineB.addTask({ title: 'B 机任务' })
	assert.equal(second.conflict, true)
	const data = await readData(dir)
	assert.deepEqual(data.tasks.map((task) => task.title).sort(), ['A 机任务', 'B 机任务'].sort())
	assert.deepEqual(data.tasks.map((task) => task.id), ['t1', 't2'])
	assert.ok((await stat(path.join(dir, 'tasks.json'))).mtimeMs >= mtimeBefore)
	await rm(dir, { recursive: true, force: true })
})

test('reads and task getters return deep copies', async () => {
	const { dir, store } = await makeStore()
	const { task } = await store.addTask({ title: '不可被外部改坏', tags: ['原标签'] })
	const copied = store.getTask(task.id)
	copied.title = '被改坏了'
	copied.tags.push('污染')
	assert.equal(store.getTask(task.id).title, '不可被外部改坏')
	assert.deepEqual(store.getTask(task.id).tags, ['原标签'])
	const listed = store.list()
	listed[0].status = 'done'
	assert.equal(store.getTask(task.id).status, 'todo')
	const snapshot = store.read()
	snapshot.tasks[0].title = 'x'
	assert.equal(store.getTask(task.id).title, '不可被外部改坏')
	await rm(dir, { recursive: true, force: true })
})

test('snapshots older than backupKeepDays are pruned', async () => {
	const { dir, store } = await makeStore({ backupKeepDays: 30 })
	const old = path.join(dir, 'backups', '2000-01-01@oldmachine')
	await mkdir(old, { recursive: true })
	await writeFile(path.join(old, 'tasks.json'), '{"meta":{},"projects":[],"tasks":[]}', 'utf8')

	await store.ensureDailySnapshot() // triggers prune through a fresh init below
	const reopened = new TaskStore({ dataDir: dir, machineId: 'testmach', backupKeepDays: 30, logger: quiet, now })
	await reopened.init()
	const backups = await readdir(path.join(dir, 'backups'))
	assert.equal(backups.includes('2000-01-01@oldmachine'), false)
	assert.equal(backups.some((name) => name.startsWith('2026-11-27@testmach')), true)
	await rm(dir, { recursive: true, force: true })
})

test('ensureDailySnapshot creates exactly one snapshot per day', async () => {
	const { dir, store } = await makeStore()
	const first = await store.ensureDailySnapshot()
	assert.equal(first.created, false) // init already wrote today's snapshot
	const second = await store.ensureDailySnapshot()
	assert.equal(second.created, false)
	assert.equal((await readdir(path.join(dir, 'backups'))).length, 1)
	await rm(dir, { recursive: true, force: true })
})

test('machineId is a stable eight-hex-character hash of the hostname', () => {
	const id = machineId()
	assert.match(id, /^[0-9a-f]{8}$/)
	assert.equal(machineId('same-host'), machineId('same-host'))
	assert.notEqual(machineId('host-a'), machineId('host-b'))
})

test('importCandidates resolves parentKey inside one batch and skips existing keys', async () => {
	const { dir, store } = await makeStore()
	const batch = [
		{ key: 'note:a', external_key: 'note:a.md', title: 'alpha 顶层任务', priority: 'P1', due: '2026-11-30', source: { type: 'note', ref: 'a.md' } },
		{ key: 'note:b', external_key: 'note:b.md', title: '子任务一', priority: 'P1', parentKey: 'note:a', source: { type: 'note', ref: 'b.md' } },
		{ key: 'note:c', external_key: 'note:c.md', title: '子任务二', priority: 'P2', parentKey: 'note:a', source: { type: 'note', ref: 'c.md' } },
	]
	const first = await store.importCandidates(batch)
	assert.equal(first.created.length, 3)
	assert.deepEqual(first.created.map((task) => task.id), ['t1', 't2', 't3'])
	const parentId = first.created[0].id
	assert.deepEqual(first.created[1].parent, parentId)
	assert.deepEqual(first.created[2].parent, parentId)
	// Project inference falls back to the first project for titles that name none;
	// the intake layer adds the parent's project for sub-items whose own text names none.
	assert.deepEqual(first.created.map((task) => task.projects), [['p1'], ['p1'], ['p1']])
	assert.equal(first.created[0].due, toLocalIso(new Date(2026, 10, 30, 18, 0)))

	const again = await store.importCandidates(batch)
	assert.equal(again.created.length, 0)
	assert.deepEqual(again.skipped.map((entry) => entry.reason), ['exists', 'exists', 'exists'])
	assert.equal(store.read().tasks.length, 3)
	await rm(dir, { recursive: true, force: true })
})

test('assignee and watch are normalized, capped and patchable', async () => {
	const { dir, store } = await makeStore()
	const longName = `张三 ${'x'.repeat(200)}`
	const { task } = await store.addTask({ title: '帮张三看的 bug', assignee: `  ${longName}  `, watch: true })
	assert.equal(task.assignee.length, 120, 'assignee is capped')
	assert.equal(task.assignee.startsWith('张三 x'), true, 'assignee is trimmed and whitespace-collapsed')
	assert.equal(task.watch, true)

	const { task: plain } = await store.addTask({ title: '我自己的任务' })
	assert.equal(plain.assignee, null)
	assert.equal(plain.watch, false)

	// `assignee: ''` means "me" again; a non-boolean watch is ignored.
	const cleared = await store.updateTask(task.id, { assignee: '   ', watch: 'yes', priority: 'P0' })
	assert.equal(cleared.task.assignee, null)
	assert.equal(cleared.task.watch, true, 'non-boolean watch leaves the flag alone')
	assert.equal(cleared.task.priority, 'P0')

	const watched = await store.updateTask(plain.id, { assignee: '李四 Si Li', watch: false })
	assert.equal(watched.task.assignee, '李四 Si Li')
	assert.equal(watched.task.watch, false)

	// The fields survive a reload (they are part of the stored shape).
	const reopened = new TaskStore({ dataDir: dir, machineId: 'testmach', logger: quiet, now })
	const reloaded = await reopened.init()
	assert.equal(reloaded.tasks.find((entry) => entry.id === task.id).watch, true)
	assert.equal(reloaded.tasks.find((entry) => entry.id === plain.id).assignee, '李四 Si Li')
	await rm(dir, { recursive: true, force: true })
})

test('projects carry an explicit row order and new projects append to it', async () => {
	const { dir, store } = await makeStore()
	const seeded = store.read().projects
	assert.deepEqual(seeded.map((project) => project.order), [0])
	assert.deepEqual(store.projectsOrdered().map((project) => project.id), seeded.map((project) => project.id))

	const { projects } = await store.projects('add', { name: '个人/任务中枢', kind: 'personal' })
	const added = projects.find((project) => project.name === '个人/任务中枢')
	assert.equal(added.order, 1, 'a new project appends after the highest order')
	assert.deepEqual(projects.map((project) => project.id), [...seeded.map((project) => project.id), added.id])
	await rm(dir, { recursive: true, force: true })
})

test('seedState and compareTasks keep the expected ordering contract', () => {
	const state = seedState(now)
	assert.equal(state.meta.schema, 1)
	assert.equal(state.projects.length, 0)
	const ordered = [
		{ id: 't1', priority: 'P2', due: null, created_at: '2026-11-27T09:00+08:00' },
		{ id: 't2', priority: 'P1', due: '2026-11-28T18:00+08:00', created_at: '2026-11-27T09:00+08:00' },
		{ id: 't3', priority: 'P1', due: '2026-11-27T18:00+08:00', created_at: '2026-11-27T09:00+08:00' },
		{ id: 't4', priority: 'P0', due: null, created_at: '2026-11-27T09:00+08:00' },
	].sort(compareTasks)
	assert.deepEqual(ordered.map((task) => task.id), ['t4', 't3', 't2', 't1'])
	assert.equal(isOpenTask({ status: 'todo' }), true)
	assert.equal(isOpenTask({ status: 'unverified' }), false)
})

test('applyActivity persists active_weeks (deduped, sorted) across a reload', async () => {
	const { dir, store } = await makeStore()
	const outcome = await store.applyActivity([
		{ projectId: 'p1', weeks: ['2026-02-05', '2026-01-01', '2026-01-15', '2026-01-01'] },
		{ projectId: 'p999', weeks: ['2026-01-01'] },
	])
	assert.deepEqual(outcome.updated, ['p1'], 'unknown project ids are skipped, not failed')
	assert.deepEqual(outcome.skipped, [{ projectId: 'p999', reason: 'unknown-project' }])
	const onDisk = (await readData(dir)).projects.find((project) => project.id === 'p1')
	assert.deepEqual(onDisk.active_weeks, ['2026-01-01', '2026-01-15', '2026-02-05'])

	// A fresh store reloads the file and normalizeProject keeps the field.
	const fresh = new TaskStore({ dataDir: dir, machineId: 'testmach', logger: quiet, now })
	await fresh.init()
	const reloaded = fresh.read().projects.find((project) => project.id === 'p1')
	assert.deepEqual(reloaded.active_weeks, ['2026-01-01', '2026-01-15', '2026-02-05'], 'active_weeks survives the load normalization')

	// An empty entry clears the field (re-scan after the project was renamed away).
	await store.applyActivity([{ projectId: 'p1', weeks: [] }])
	assert.deepEqual((await readData(dir)).projects.find((project) => project.id === 'p1').active_weeks, [])
	await rm(dir, { recursive: true, force: true })
})
