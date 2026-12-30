/**
 * The six-state machine, `unverified`, dependency blocking/unlocking and the
 * recurring-task respawn — all through the public store API.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { TaskStore } from '../lib/store.js'
import { toLocalIso } from '../lib/timeparse.js'

const quiet = { info() {}, warn() {}, error() {} }

/** Build a store whose clock the test controls. @param {Date} start - initial clock. @returns {Promise<{dir: string, store: TaskStore, clock: {value: Date}}>} */
async function makeStore(start = new Date(2026, 10, 27, 10, 0, 0)) {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-test-'))
	const clock = { value: start }
	const store = new TaskStore({
		dataDir: dir,
		machineId: 'testmach',
		logger: quiet,
		now: () => new Date(clock.value),
	})
	await store.init()
	// The open-source store ships no seed projects; add one neutral project so
	// task inference has a default home.
	await store.projects('add', { name: '工作/alpha', kind: 'company-project' })
	return { dir, store, clock }
}

test('todo → doing → done (with evidence) and done_at is recorded', async () => {
	const { dir, store, clock } = await makeStore()
	const { task } = await store.addTask({ title: '出 timing 报告', acceptance: '报告已交付' })
	assert.equal(task.status, 'todo')

	const started = await store.updateTask(task.id, { status: 'doing' })
	assert.equal(started.task.status, 'doing')

	clock.value = new Date(2026, 10, 27, 15, 30, 0)
	const finished = await store.completeTask(task.id, '报告 D:\\out\\timing.md#L12')
	assert.equal(finished.task.status, 'done')
	assert.equal(finished.task.acceptance.evidence, '报告 D:\\out\\timing.md#L12')
	assert.equal(finished.task.done_at, toLocalIso(new Date(2026, 10, 27, 15, 30, 0)))
	await rm(dir, { recursive: true, force: true })
})

test('finishing without evidence lands in unverified, and evidence promotes it to done', async () => {
	const { dir, store } = await makeStore()
	const { task } = await store.addTask({ title: '整理 buglist 表格' })

	const unverified = await store.completeTask(task.id)
	assert.equal(unverified.task.status, 'unverified')
	assert.equal(unverified.task.acceptance.evidence, '')
	assert.equal(unverified.task.done_at !== null, true)

	const promoted = await store.updateTask(task.id, { status: 'done', acceptance: { evidence: 'xlsx 第 3 行' } })
	assert.equal(promoted.task.status, 'done')
	assert.equal(promoted.task.acceptance.evidence, 'xlsx 第 3 行')

	// A manual `done` patch without evidence degrades to unverified instead of lying.
	const other = await store.addTask({ title: '另一种无证据完成' })
	const degraded = await store.updateTask(other.task.id, { status: 'done' })
	assert.equal(degraded.task.status, 'unverified')
	await rm(dir, { recursive: true, force: true })
})

test('waiting requires waiting_on; blocked is derived from depends', async () => {
	const { dir, store } = await makeStore()
	const { task } = await store.addTask({ title: '等 DV 验证的寄存器修复' })
	await assert.rejects(() => store.updateTask(task.id, { status: 'waiting' }), /waiting_on/)
	const waiting = await store.updateTask(task.id, { status: 'waiting', waiting_on: 'DV 验证（老王）' })
	assert.equal(waiting.task.status, 'waiting')
	assert.equal(waiting.task.waiting_on, 'DV 验证（老王）')

	const parent = await store.addTask({ title: '先做基线指纹' })
	const blocked = await store.addTask({ title: '再做报告', depends: [parent.task.id] })
	assert.equal(blocked.task.status, 'blocked')

	const unlocked = await store.completeTask(parent.task.id, '基线已存')
	assert.equal(unlocked.task.status, 'done')
	assert.deepEqual(unlocked.unlocked, [blocked.task.id])
	assert.equal(store.getTask(blocked.task.id).status, 'todo')
	await rm(dir, { recursive: true, force: true })
})

test('invalid input is rejected loudly', async () => {
	const { dir, store } = await makeStore()
	await assert.rejects(() => store.addTask({ title: '   ' }), /title/)
	await assert.rejects(() => store.addTask({ title: 'x', status: 'finished' }), /未知状态/)
	await assert.rejects(() => store.addTask({ title: 'x', priority: 'P9' }), /优先级/)
	await assert.rejects(() => store.addTask({ title: 'x', depends: ['t99'] }), /依赖的任务/)
	await assert.rejects(() => store.addTask({ title: 'x', projects: ['不存在的项目'] }), /未知项目/)
	await assert.rejects(() => store.addTask({ title: 'x', due: '某个时候' }), /无法识别时间/)
	await assert.rejects(() => store.addTask({ title: 'x', every: '偶尔' }), /无法识别周期规则/)
	await assert.rejects(() => store.updateTask('t99', { title: 'y' }), /找不到任务/)
	const { task } = await store.addTask({ title: '正常任务' })
	await assert.rejects(() => store.updateTask(task.id, { depends: [task.id] }), /不能依赖自己/)
	await rm(dir, { recursive: true, force: true })
})

test('an unfinished dependency does not unlock a blocked task', async () => {
	const { dir, store } = await makeStore()
	const parent = await store.addTask({ title: '依赖父任务' })
	const child = await store.addTask({ title: '依赖子任务', depends: [parent.task.id] })
	assert.equal(child.task.status, 'blocked')
	const unverified = await store.completeTask(parent.task.id) // no evidence
	assert.equal(unverified.task.status, 'unverified')
	assert.deepEqual(unverified.unlocked, [])
	assert.equal(store.getTask(child.task.id).status, 'blocked')
	await rm(dir, { recursive: true, force: true })
})

test('a recurring task spawns its next instance when completed', async () => {
	const { dir, store, clock } = await makeStore()
	clock.value = new Date(2026, 10, 27, 10, 0, 0) // Friday
	const { task } = await store.addTask({ title: '每天复盘 buglist', every: '工作日18点' })
	assert.equal(task.every, '工作日18点')
	assert.equal(task.every_parsed.kind, 'weekdays')
	assert.equal(task.due, toLocalIso(new Date(2026, 10, 27, 18, 0)))

	clock.value = new Date(2026, 10, 27, 18, 30, 0)
	const finished = await store.completeTask(task.id, '当天复盘已发')
	assert.equal(finished.task.status, 'done')
	assert.equal(finished.spawned !== null, true)
	assert.equal(finished.task.spawned_id, finished.spawned.id)
	assert.equal(finished.spawned.status, 'todo')
	assert.equal(finished.spawned.every, '工作日18点')
	// Friday evening → the next working day is Monday 18:00.
	assert.equal(finished.spawned.due, toLocalIso(new Date(2026, 10, 30, 18, 0)))
	assert.equal(finished.spawned.acceptance.evidence, '')
	assert.equal(finished.spawned.done_at, null)
	assert.equal(finished.spawned.spawned_id, null)

	// Completing the same instance again (e.g. to add evidence) spawns nothing.
	const again = await store.completeTask(task.id, '补上证据')
	assert.equal(again.spawned, null)
	assert.equal(store.read().tasks.length, 2)
	await rm(dir, { recursive: true, force: true })
})

test('a finished recurring task without a successor is respawned by the safety net', async () => {
	const { dir, store, clock } = await makeStore()
	clock.value = new Date(2026, 10, 27, 9, 0, 0)
	// Created already finished (a crash or a hand-edited file can look like this).
	const { task } = await store.addTask({ title: '每周一三五 写周报', every: '每周一三五', status: 'unverified' })
	assert.equal(task.spawned_id, null)
	const first = await store.spawnMissedRecurrence()
	assert.equal(first.length, 1)
	// Idempotent: the successor is linked through `spawned_id`, so a second pass is quiet.
	assert.deepEqual(await store.spawnMissedRecurrence(), [])
	const spawned = store.read().tasks.filter((entry) => entry.id !== task.id)
	assert.equal(spawned.length, 1)
	assert.equal(spawned[0].status, 'todo')
	assert.equal(spawned[0].every, '每周一三五')
	assert.notEqual(store.getTask(task.id).spawned_id, null)
	await rm(dir, { recursive: true, force: true })
})

test('a non-recurring task spawns nothing', async () => {
	const { dir, store } = await makeStore()
	const { task } = await store.addTask({ title: '一次性任务' })
	const finished = await store.completeTask(task.id, '完成')
	assert.equal(finished.spawned, null)
	assert.equal(finished.task.spawned_id, null)
	await rm(dir, { recursive: true, force: true })
})

test('escalateTask raises priority in P2 → P1 → P0 order and stops at P0', async () => {
	const { dir, store } = await makeStore()
	const { task } = await store.addTask({ title: '逾期任务', due: '今天9点', priority: 'P2' })
	const at = new Date(2026, 10, 27, 10, 0, 0)
	const first = await store.escalateTask(task.id, at)
	assert.equal(first.task.priority, 'P1')
	assert.equal(first.task.remind_state, 'escalated')
	assert.equal(first.task.escalate_count, 1)
	const second = await store.escalateTask(task.id, at)
	assert.equal(second.task.priority, 'P0')
	const third = await store.escalateTask(task.id, at)
	assert.equal(third.task.priority, 'P0')
	assert.equal(third.task.escalate_count, 3)
	await rm(dir, { recursive: true, force: true })
})

test('finishing a parent cascades done to its whole open subtree', async () => {
	const { dir, store } = await makeStore()
	const { task: parent } = await store.addTask({ title: '父任务' })
	const { task: todoChild } = await store.addTask({ title: '待办子任务', parent: parent.id })
	const { task: doingChild } = await store.addTask({ title: '进行中子任务', parent: parent.id, status: 'doing' })
	const { task: waitingChild } = await store.addTask({ title: '等待子任务', parent: parent.id, status: 'waiting', waiting_on: '等 DV' })
	const { task: grandChild } = await store.addTask({ title: '孙任务', parent: todoChild.id })
	const { task: doneChild } = await store.addTask({ title: '已完成子任务', parent: parent.id })
	await store.completeTask(doneChild.id, '早已完成')
	const doneBefore = store.getTask(doneChild.id).done_at
	const { task: unrelated } = await store.addTask({ title: '无关节事' })

	const result = await store.completeTask(parent.id, '父任务验收通过')
	assert.equal(result.task.status, 'done')
	// All open descendants finished, in any depth, with the traceable marker
	// naming their DIRECT parent (grandchild cites t2, its own parent).
	const cascadedIds = result.cascaded.map((entry) => entry.id).sort()
	assert.deepEqual(cascadedIds, [doingChild.id, grandChild.id, todoChild.id, waitingChild.id].sort())
	for (const entry of result.cascaded) {
		assert.equal(entry.status, 'done')
		assert.equal(entry.acceptance.evidence, `随父任务 ${entry.id === grandChild.id ? todoChild.id : parent.id} 完成`)
		assert.notEqual(entry.done_at, null)
	}
	// A waiting child drops its reason with the wait.
	assert.equal(store.getTask(waitingChild.id).waiting_on, null)
	// The already-done child is untouched (same done_at, no marker overwrite).
	const doneAfter = store.getTask(doneChild.id)
	assert.equal(doneAfter.done_at, doneBefore)
	assert.notEqual(doneAfter.acceptance.evidence, `随父任务 ${parent.id} 完成`)
	// Unrelated tasks are never touched.
	assert.equal(store.getTask(unrelated.id).status, 'todo')
	await rm(dir, { recursive: true, force: true })
})

test('an unverified parent cascades unverified; reopening does not cascade back', async () => {
	const { dir, store } = await makeStore()
	const { task: parent } = await store.addTask({ title: '无证据父任务' })
	const { task: child } = await store.addTask({ title: '子任务', parent: parent.id })

	const result = await store.completeTask(parent.id, '')
	assert.equal(result.task.status, 'unverified')
	assert.equal(result.cascaded.length, 1)
	assert.equal(result.cascaded[0].status, 'unverified')
	assert.equal(result.cascaded[0].acceptance.evidence, '')

	// Reopen the parent: the children stay finished (history is history).
	await store.updateTask(parent.id, { status: 'todo' })
	assert.equal(store.getTask(parent.id).status, 'todo')
	assert.equal(store.getTask(child.id).status, 'unverified')
	await rm(dir, { recursive: true, force: true })
})

test('a status patch to done cascades to children and fires the writeback hook per task', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-test-'))
	const writebacks = []
	const store2 = new TaskStore({
		dataDir: dir,
		machineId: 'testmach',
		logger: quiet,
		now: () => new Date(2026, 10, 27, 10, 0, 0),
		onCompleted: async (task) => { writebacks.push(task.id) },
	})
	await store2.init()
	// No seed projects: add one so addTask has a default home.
	await store2.projects('add', { name: '工作/alpha', kind: 'company-project' })
	const { task: parent } = await store2.addTask({ title: '父任务', acceptance: '判据' })
	const { task: child } = await store2.addTask({ title: '子任务', parent: parent.id, acceptance: '判据' })

	// The drawer's status dropdown is a completion path like any other.
	const patched = await store2.updateTask(parent.id, { status: 'done', acceptance: { evidence: '验收记录' } })
	assert.equal(patched.task.status, 'done')
	assert.deepEqual(patched.cascaded.map((entry) => entry.id), [child.id])
	assert.equal(store2.getTask(child.id).status, 'done')
	// completeTask fires the hook for the finished task AND its done children.
	await store2.completeTask(parent.id, '验收记录')
	assert.equal(writebacks.includes(child.id), true, 'the cascaded child reaches the writeback hook')
	await rm(dir, { recursive: true, force: true })
})
