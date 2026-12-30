/**
 * Weekly activity report (read-only).
 *
 * Weeks are natural weeks: they start on Monday 00:00 local time and end on
 * Sunday 23:59; the last week in the report is the current one. Every count is
 * derived from the stored timestamps (`created_at`, `done_at`, `due`) — nothing
 * is recomputed from the file names or the notes.
 */

import { isOpenTask } from './store.js'
import { toLocalIso } from './timeparse.js'

/** Days per week. */
const DAY_MS = 86_400_000

/** Week length in milliseconds. */
const WEEK_MS = 7 * DAY_MS

/** Default (and maximum) number of weeks. */
export const REPORT_WEEKS_DEFAULT = 4
export const REPORT_WEEKS_MAX = 52

/**
 * Local midnight of the Monday on or before `date`.
 * @param {Date} date - any instant.
 * @returns {Date} Monday 00:00 local.
 */
export function mondayOf(date) {
	const local = new Date(date.getFullYear(), date.getMonth(), date.getDate())
	// getDay(): Sunday is 0, so Sunday belongs to the week that started 6 days ago.
	const weekday = (local.getDay() + 6) % 7
	return new Date(local.getFullYear(), local.getMonth(), local.getDate() - weekday)
}

/**
 * Clamp a requested number of weeks into 1..52.
 * @param {unknown} value - requested weeks.
 * @returns {number} the clamped count.
 */
export function clampWeeks(value) {
	const amount = Number(value)
	if (!Number.isFinite(amount)) return REPORT_WEEKS_DEFAULT
	return Math.min(REPORT_WEEKS_MAX, Math.max(1, Math.round(amount)))
}

/**
 * The week windows, oldest first, ending with the current week.
 * @param {number} weeks - number of weeks.
 * @param {Date} now - current instant.
 * @returns {Array<{start: Date, end: Date}>} windows (end exclusive, i.e. next Monday 00:00).
 */
export function weekWindows(weeks, now) {
	const thisMonday = mondayOf(now)
	const windows = []
	for (let index = weeks - 1; index >= 0; index--) {
		const start = new Date(thisMonday.getFullYear(), thisMonday.getMonth(), thisMonday.getDate() - 7 * index)
		windows.push({ start, end: new Date(start.getTime() + WEEK_MS) })
	}
	return windows
}

/**
 * Parse a stored timestamp into milliseconds.
 * @param {unknown} value - ISO-ish string.
 * @returns {number|null} the epoch milliseconds, or null.
 */
export function timeOf(value) {
	if (typeof value !== 'string' || value.length === 0) return null
	const parsed = Date.parse(value)
	return Number.isFinite(parsed) ? parsed : null
}

/**
 * Bucket the tasks of one week.
 * @param {object[]} tasks - all tasks.
 * @param {{start: Date, end: Date}} window - the week (end exclusive).
 * @param {Map<string, object>} projectById - project lookup.
 * @returns {{start: Date, end: Date, done: number, created: number, overdue: number, open: number, byProject: object[]}} the week.
 */
function bucketWeek(tasks, window, projectById) {
	const startMs = window.start.getTime()
	const endMs = window.end.getTime()
	const byProject = new Map()
	const touch = (task) => {
		for (const id of task.projects ?? []) {
			if (!byProject.has(id)) byProject.set(id, { projectId: id, name: projectById.get(id)?.name ?? id, done: 0, created: 0 })
		}
	}
	let done = 0
	let created = 0
	let overdue = 0
	let open = 0
	for (const task of tasks) {
		const createdMs = timeOf(task.created_at)
		const doneMs = timeOf(task.done_at)
		const dueMs = timeOf(task.due)
		const finishedThisWeek = doneMs !== null && doneMs >= startMs && doneMs < endMs
		const createdThisWeek = createdMs !== null && createdMs >= startMs && createdMs < endMs
		// Overdue at the end of the week: due inside the week and not done by then.
		const overdueThisWeek = dueMs !== null && dueMs >= startMs && dueMs < endMs
			&& !(doneMs !== null && doneMs < endMs)
		// Still open now and already existing when the week ended.
		const openThisWeek = isOpenTask(task) && (createdMs === null || createdMs < endMs)
		if (finishedThisWeek) done += 1
		if (createdThisWeek) created += 1
		if (overdueThisWeek) overdue += 1
		if (openThisWeek) open += 1
		if (finishedThisWeek || createdThisWeek) {
			touch(task)
			for (const id of task.projects ?? []) {
				const entry = byProject.get(id)
				if (entry === undefined) continue
				if (finishedThisWeek) entry.done += 1
				if (createdThisWeek) entry.created += 1
			}
		}
	}
	return {
		start: window.start,
		end: window.end,
		done,
		created,
		overdue,
		open,
		byProject: [...byProject.values()].sort((a, b) => (
			b.done === a.done ? b.created - a.created || a.name.localeCompare(b.name) : b.done - a.done
		)),
	}
}

/**
 * Build the weekly report.
 *
 * @param {object} options - inputs.
 * @param {object[]} options.tasks - every task.
 * @param {object[]} options.projects - every project.
 * @param {number} [options.weeks] - how many weeks (clamped to 1..52, default 4).
 * @param {() => Date} [options.now] - injectable clock.
 * @returns {{weeks: object[], totals: object, generatedAt: string}} the report.
 */
export function buildWeeklyReport(options = {}) {
	const tasks = Array.isArray(options.tasks) ? options.tasks : []
	const projects = Array.isArray(options.projects) ? options.projects : []
	const weeks = clampWeeks(options.weeks ?? REPORT_WEEKS_DEFAULT)
	const now = options.now ?? (() => new Date())
	const current = now()
	const projectById = new Map(projects.map((project) => [project.id, project]))
	const windows = weekWindows(weeks, current)

	const buckets = windows.map((window) => bucketWeek(tasks, window, projectById))
	const reportWeeks = buckets.map((bucket) => ({
		start: toLocalIso(bucket.start),
		end: toLocalIso(new Date(bucket.end.getTime() - 60_000)),
		done: bucket.done,
		created: bucket.created,
		overdue: bucket.overdue,
		open: bucket.open,
		byProject: bucket.byProject,
	}))

	const totalsByProject = new Map()
	const totals = { done: 0, created: 0, overdue: 0, open: 0 }
	for (const bucket of buckets) {
		totals.done += bucket.done
		totals.created += bucket.created
		totals.overdue += bucket.overdue
		totals.open += bucket.open
		for (const entry of bucket.byProject) {
			if (!totalsByProject.has(entry.projectId)) {
				totalsByProject.set(entry.projectId, { projectId: entry.projectId, name: entry.name, done: 0, created: 0 })
			}
			const target = totalsByProject.get(entry.projectId)
			target.done += entry.done
			target.created += entry.created
		}
	}
	totals.byProject = [...totalsByProject.values()]
		.filter((entry) => entry.done > 0 || entry.created > 0)
		.sort((a, b) => (b.done === a.done ? b.created - a.created || a.name.localeCompare(b.name) : b.done - a.done))
	// `open` summed over the weeks counts a long-lived task once per week; the
	// unique current count is reported separately for the headline.
	totals.openCurrent = tasks.filter((task) => isOpenTask(task) && (timeOf(task.created_at) ?? 0) <= current.getTime()).length

	return { weeks: reportWeeks, totals, generatedAt: toLocalIso(current) }
}
