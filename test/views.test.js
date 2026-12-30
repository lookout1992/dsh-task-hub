/**
 * View projections the panel renders: by status, by project (a task in two
 * projects is one object shown twice), the cross-project aggregate, the schedule
 * buckets and the badge counters. All pure functions over a plain task list.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
	aggregateBuckets,
	buildStateView,
	groupByProject,
	groupByStatus,
	scheduleBuckets,
	todayCounts,
} from '../lib/api.js'
import { toLocalIso } from '../lib/timeparse.js'

const NOW = new Date(2026, 10, 27, 10, 0, 0) // Friday

/** @param {...number} parts - local date parts. @returns {string} */
function iso(...parts) {
	const [year, month, day, hour, minute] = parts
	return toLocalIso(new Date(year, month - 1, day, hour ?? 0, minute ?? 0, 0, 0))
}

const projects = [
	{ id: 'p1', name: '工作/alpha', kind: 'company-project', status: 'active', color: '#4f7cff', deadline: iso(2026, 12, 15, 18, 0) },
	{ id: 'p2', name: '工作/beta', kind: 'company-project', status: 'active', color: '#c8a24a', deadline: null },
	{ id: 'p7', name: '公司杂事', kind: 'company-misc', status: 'active', color: '#3fa76b', deadline: null },
	{ id: 'p8', name: '个人开发', kind: 'personal', status: 'archived', color: '#8a63d2', deadline: null },
]

const tasks = [
	{ id: 't1', title: '逾期的 alpha 报告', projects: ['p1'], status: 'todo', priority: 'P0', due: iso(2026, 11, 26, 18, 0) },
	{ id: 't2', title: '今天到期的跨项目任务', projects: ['p1', 'p2'], status: 'doing', priority: 'P1', due: iso(2026, 11, 27, 18, 0) },
	{ id: 't3', title: '本周的 beta 分析', projects: ['p2'], status: 'todo', priority: 'P2', due: iso(2026, 11, 30, 18, 0) },
	{ id: 't4', title: '等 DV 的杂事', projects: ['p7'], status: 'waiting', priority: 'P1', due: null },
	{ id: 't5', title: '做完但没证据', projects: ['p1'], status: 'unverified', priority: 'P1', due: iso(2026, 11, 25, 18, 0) },
	{ id: 't6', title: '已完成任务', projects: ['p7'], status: 'done', priority: 'P1', due: null },
	{ id: 't7', title: '没有项目的任务', projects: [], status: 'todo', priority: 'P1', due: null },
	{ id: 't8', title: '第七天到期', projects: ['p8'], status: 'todo', priority: 'P2', due: iso(2026, 12, 3, 18, 0) },
]

test('groupByStatus covers all six statuses and keeps every task in exactly one', () => {
	const groups = groupByStatus(tasks)
	assert.deepEqual(Object.keys(groups), ['todo', 'doing', 'waiting', 'blocked', 'unverified', 'done'])
	assert.deepEqual(groups.todo.map((task) => task.id), ['t1', 't7', 't3', 't8'])
	assert.deepEqual(groups.doing.map((task) => task.id), ['t2'])
	assert.deepEqual(groups.waiting.map((task) => task.id), ['t4'])
	assert.deepEqual(groups.blocked, [])
	assert.deepEqual(groups.unverified.map((task) => task.id), ['t5'])
	assert.deepEqual(groups.done.map((task) => task.id), ['t6'])
	const total = Object.values(groups).reduce((sum, list) => sum + list.length, 0)
	assert.equal(total, tasks.length)
	// Sorting inside a column follows priority first.
	assert.equal(groups.todo[0].priority, 'P0')
})

test('groupByProject shows a multi-project task in every project column as one object', () => {
	const { columns, unassigned } = groupByProject(tasks, projects)
	assert.deepEqual(columns.map((column) => column.projectId), ['p1', 'p2', 'p7', 'p8'])
	const p1 = columns.find((column) => column.projectId === 'p1')
	const p2 = columns.find((column) => column.projectId === 'p2')
	assert.deepEqual(p1.tasks.map((task) => task.id).sort(), ['t1', 't2', 't5'])
	assert.deepEqual(p2.tasks.map((task) => task.id).sort(), ['t2', 't3'])
	// Same object, not a copy: completing it once must be visible everywhere.
	assert.equal(p1.tasks.find((task) => task.id === 't2'), p2.tasks.find((task) => task.id === 't2'))
	assert.equal(columns.find((column) => column.projectId === 'p8').tasks.length, 1)
	assert.deepEqual(unassigned.map((task) => task.id), ['t7'])
	assert.equal(columns[0].deadline, iso(2026, 12, 15, 18, 0))
})

test('aggregateBuckets splits overdue / today / doing / week / unverified', () => {
	const buckets = aggregateBuckets(tasks, NOW)
	assert.deepEqual(buckets.overdue.map((task) => task.id), ['t1'])
	assert.deepEqual(buckets.today.map((task) => task.id), ['t2'])
	assert.deepEqual(buckets.doing.map((task) => task.id), ['t2'])
	assert.deepEqual(buckets.week.map((task) => task.id), ['t3', 't8'])
	assert.deepEqual(buckets.unverified.map((task) => task.id), ['t5'])
	// Finished tasks never leak into the open buckets.
	assert.equal(buckets.today.some((task) => task.id === 't6'), false)
})

test('scheduleBuckets produces overdue + seven days + no-due', () => {
	const schedule = scheduleBuckets(tasks, NOW)
	assert.deepEqual(schedule.overdue.map((task) => task.id), ['t1'])
	assert.equal(schedule.days.length, 7)
	assert.equal(schedule.days[0].date, '2026-11-27')
	assert.equal(schedule.days[0].label, '今天')
	assert.equal(schedule.days[1].label, '明天')
	assert.deepEqual(schedule.days[0].tasks.map((task) => task.id), ['t2'])
	assert.deepEqual(schedule.days[1].tasks, [])
	assert.deepEqual(schedule.days[3].tasks.map((task) => task.id), ['t3']) // 2026-11-30
	assert.deepEqual(schedule.days[6].tasks.map((task) => task.id), ['t8']) // 2026-12-03
	assert.deepEqual(schedule.nodue.map((task) => task.id), ['t4', 't7'])
	// The finished task with no due date stays out of the schedule.
	assert.equal(schedule.nodue.some((task) => task.id === 't6'), false)
})

test('todayCounts feeds the sidebar badge', () => {
	const counts = todayCounts(tasks, NOW)
	assert.deepEqual(counts, { due: 1, overdue: 1, doing: 1, waiting: 1, unverified: 1, open: 6 })
})

test('buildStateView sorts the task list and keeps the store shape', () => {
	const view = buildStateView({ meta: { schema: 1, seq: 8 }, projects, tasks }, NOW)
	assert.deepEqual(Object.keys(view), ['meta', 'projects', 'tasks', 'today'])
	assert.equal(view.tasks.length, tasks.length)
	assert.equal(view.tasks[0].priority, 'P0')
	assert.equal(view.tasks[view.tasks.length - 1].priority, 'P2')
	assert.equal(view.today.overdue, 1)
	assert.equal(view.meta.seq, 8)
})
