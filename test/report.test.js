/**
 * Weekly report: natural weeks (Monday 00:00 local), per-week counters, the
 * per-project breakdown and the totals block.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'

import { buildWeeklyReport, clampWeeks, mondayOf, weekWindows } from '../lib/report.js'
import { handleApiRequest } from '../lib/api.js'

const now = () => new Date(2026, 10, 27, 15, 0, 0) // Friday 2026-11-27 15:00
const quiet = { info() {}, warn() {}, error() {} }

const PROJECTS = [
	{ id: 'p1', name: '工作/alpha', kind: 'company-project' },
	{ id: 'p2', name: '工作/beta', kind: 'company-project' },
	{ id: 'p7', name: '公司杂事', kind: 'company-misc' },
]

// Weeks: 11-09..11-15, 11-16..11-22, 11-23..11-29 (current), 11-30..12-06.
const TASKS = [
	// created last week, finished this week
	{ id: 't1', title: '上周建、本周完成', status: 'done', created_at: '2026-11-18T10:00+08:00', done_at: '2026-11-25T09:00+08:00', due: null, projects: ['p1'] },
	// created this week, still open
	{ id: 't2', title: '本周新建', status: 'todo', created_at: '2026-11-26T10:00+08:00', done_at: null, due: null, projects: ['p1'] },
	// created two weeks ago, due last week, still open → overdue last week
	{ id: 't3', title: '上周逾期', status: 'todo', created_at: '2026-11-10T10:00+08:00', done_at: null, due: '2026-11-20T18:00+08:00', projects: ['p2'] },
	// created two weeks ago, finished last week
	{ id: 't4', title: '上周完成', status: 'done', created_at: '2026-11-11T10:00+08:00', done_at: '2026-11-21T11:00+08:00', due: null, projects: ['p2'] },
	// created long ago, no due, still open → open in every week window
	{ id: 't5', title: '陈年老任务', status: 'todo', created_at: '2026-10-01T10:00+08:00', done_at: null, due: null, projects: ['p7'] },
]

/** A minimal IncomingMessage. @param {{method?: string, url?: string, body?: object}} options - request. @returns {Readable} */
function makeRequest(options = {}) {
	const request = new Readable({ read() {} })
	request.method = options.method ?? 'GET'
	request.url = options.url ?? '/'
	request.headers = { host: '127.0.0.1:51779', 'x-task-hub': '1', 'sec-fetch-site': 'same-origin' }
	request.socket = { remoteAddress: '127.0.0.1' }
	request.push(options.body === undefined ? null : JSON.stringify(options.body))
	if (options.body !== undefined) request.push(null)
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

/** Local `YYYY-MM-DD` of a date (no UTC shift). @param {Date} date - the date. @returns {string} */
function ymd(date) {
	const pad = (value) => String(value).padStart(2, '0')
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

test('weeks start on Monday 00:00 local and the last one contains today', () => {
	const friday = new Date(2026, 10, 27, 15, 0, 0)
	assert.equal(ymd(mondayOf(friday)), '2026-11-23')
	assert.equal(mondayOf(friday).getHours(), 0)
	// Sunday belongs to the week that started six days earlier.
	const sunday = new Date(2026, 10, 29, 23, 30, 0)
	assert.equal(ymd(mondayOf(sunday)), '2026-11-23')
	const windows = weekWindows(3, friday)
	assert.equal(windows.length, 3)
	assert.deepEqual(windows.map((window) => ymd(window.start)), ['2026-11-09', '2026-11-16', '2026-11-23'])
	assert.deepEqual(windows.map((window) => ymd(window.end)), ['2026-11-16', '2026-11-23', '2026-11-30'])
	assert.deepEqual(windows.map((window) => window.start.getDay()), [1, 1, 1])
})

test('the report counts done/created/overdue/open per week and per project', () => {
	const report = buildWeeklyReport({ tasks: TASKS, projects: PROJECTS, weeks: 3, now })
	assert.equal(report.weeks.length, 3)
	assert.equal(report.generatedAt, '2026-11-27T15:00+08:00')

	const [twoWeeksAgo, lastWeek, thisWeek] = report.weeks
	assert.equal(twoWeeksAgo.start, '2026-11-09T00:00+08:00')
	assert.equal(twoWeeksAgo.end, '2026-11-15T23:59+08:00')
	assert.equal(lastWeek.start, '2026-11-16T00:00+08:00')
	assert.equal(thisWeek.end, '2026-11-29T23:59+08:00')

	// Two weeks ago: t3 + t4 were created, both open at the end of that week
	// (t4 finished only the week after), so no done yet.
	assert.equal(twoWeeksAgo.created, 2)
	assert.equal(twoWeeksAgo.done, 0)
	assert.deepEqual(twoWeeksAgo.byProject.map((entry) => [entry.projectId, entry.done, entry.created]), [['p2', 0, 2]])

	// Last week: t1 created, t4 finished, t3 overdue.
	assert.equal(lastWeek.created, 1)
	assert.equal(lastWeek.done, 1)
	assert.equal(lastWeek.overdue, 1)
	assert.deepEqual(lastWeek.byProject.map((entry) => [entry.projectId, entry.done, entry.created]), [['p2', 1, 0], ['p1', 0, 1]])

	// This week: t1 finished, t2 created; t3 + t5 still open.
	assert.equal(thisWeek.done, 1)
	assert.equal(thisWeek.created, 1)
	assert.equal(thisWeek.overdue, 0)
	assert.equal(thisWeek.open, 3, 't2, t3 and t5 are still open')
	assert.deepEqual(thisWeek.byProject.map((entry) => [entry.projectId, entry.done, entry.created]), [['p1', 1, 1]])

	// Totals sum the columns and merge the project breakdown.
	assert.equal(report.totals.done, 2)
	assert.equal(report.totals.created, 4)
	assert.equal(report.totals.overdue, 1)
	// `open` is summed over the weeks: t3 + t5 count in all three windows
	// (they existed before each window closed) and t2 only in this week.
	assert.equal(report.totals.open, 7)
	assert.equal(report.totals.openCurrent, 3, 'the unique current open count')
	assert.deepEqual(
		report.totals.byProject.map((entry) => [entry.projectId, entry.done, entry.created]),
		[['p1', 1, 2], ['p2', 1, 2]],
	)
})

test('a done task never counts as overdue for the week it was finished in', () => {
	const tasks = [{
		id: 't9',
		title: '当周逾期但当周完成',
		status: 'done',
		created_at: '2026-11-23T09:00+08:00',
		due: '2026-11-24T18:00+08:00',
		done_at: '2026-11-26T10:00+08:00',
		projects: ['p1'],
	}]
	const report = buildWeeklyReport({ tasks, projects: PROJECTS, weeks: 1, now })
	assert.equal(report.weeks[0].done, 1)
	assert.equal(report.weeks[0].overdue, 0)
})

test('weeks are clamped to 1..52 and default to 4', () => {
	assert.equal(clampWeeks(0), 1)
	assert.equal(clampWeeks(-5), 1)
	assert.equal(clampWeeks(99), 52)
	assert.equal(clampWeeks('abc'), 4)
	assert.equal(clampWeeks(undefined), 4)
	assert.equal(buildWeeklyReport({ tasks: [], projects: [], now }).weeks.length, 4)
	assert.equal(buildWeeklyReport({ tasks: [], projects: [], weeks: 2, now }).weeks.length, 2)
})

test('GET /report/weekly serves the report and honours ?weeks=', async () => {
	const store = { read: () => ({ tasks: TASKS, projects: PROJECTS }) }
	const deps = { store, config: { reportWeeks: 2 }, now, logger: quiet }
	const response = makeResponse()
	await handleApiRequest(deps, makeRequest({ url: '/api/local/task-hub/report/weekly' }), response)
	assert.equal(response.status, 200)
	const body = response.json()
	assert.equal(body.ok, true)
	assert.equal(body.weeks.length, 2, 'config.reportWeeks is the default')
	assert.equal(typeof body.generatedAt, 'string')
	assert.ok(body.totals)

	const clamped = makeResponse()
	await handleApiRequest(deps, makeRequest({ url: '/api/local/task-hub/report/weekly?weeks=99' }), clamped)
	assert.equal(clamped.json().weeks.length, 52)

	const wrongMethod = makeResponse()
	await handleApiRequest(deps, makeRequest({ method: 'POST', url: '/api/local/task-hub/report/weekly' }), wrongMethod)
	assert.equal(wrongMethod.status, 405)
})
