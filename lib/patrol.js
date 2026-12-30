/**
 * The zero-token patrol.
 *
 * One interval tick does four local jobs and nothing else:
 * 1. reminder — a task whose `remind_at` passed fires once (`remind_state` `none` → `fired`);
 * 2. overdue escalation — priority climbs one step (P2 → P1 → P0) and the
 *    repeat reminder interval tightens 60 → 30 → 15 minutes;
 * 3. recurrence catch-up — a finished task with an `every` rule and no spawned
 *    successor gets one (crash safety net around `task_done`);
 * 4. daily snapshot — makes sure `backups/YYYY-MM-DD@<machine>/tasks.json` exists;
 *
 * No model, LLM, session or network call is made here: every step is a local
 * file read or write. That is what keeps an idle Harness at zero tokens
 * (DESIGN §7 acceptance #8).
 */

import { isOpenTask } from './store.js'
import { toLocalIso } from './timeparse.js'

/** Repeat-reminder intervals, in minutes, indexed by the escalation count. */
export const ESCALATION_INTERVALS_MIN = Object.freeze([60, 30, 15])

/**
 * Build a patrol instance bound to one store.
 *
 * @param {object} options - patrol options.
 * @param {import('./store.js').TaskStore} options.store - the data store.
 * @param {{remindLeadMin?: number}} [options.config] - effective plugin config.
 * @param {{info?: Function, warn?: Function, error?: Function}} [options.logger] - logger.
 * @param {() => Date} [options.now] - injectable clock.
 * @returns {{run: () => Promise<object>, state: () => object}} the patrol.
 */
export function createPatrol(options) {
	const store = options.store
	if (store === undefined) throw new Error('task-hub: createPatrol 需要一个 store')
	const logger = options.logger ?? console
	const now = options.now ?? (() => new Date())

	let running = false
	let lastRunAt = null
	let lastError = null
	let lastAlerts = []

	/**
	 * One patrol pass. Overlapping passes are skipped rather than queued, so a
	 * slow NAS never stacks ticks.
	 * @returns {Promise<{alerts: object[], ran_at: string, conflict: boolean, skipped?: boolean}>} the pass result.
	 */
	async function run() {
		if (running) return { alerts: [], ran_at: lastRunAt, conflict: false, skipped: true }
		running = true
		try {
			const at = now()
			const alerts = []

			// 0. An external writer (the other machine) may have changed the file.
			const { conflict } = await store.refresh()

			// 1. Reminders.
			const state = store.read()
			for (const task of state.tasks) {
				if (!isOpenTask(task)) continue
				if (task.remind_at === null || task.remind_at === undefined) continue
				if (task.remind_state !== 'none') continue
				const remindAt = Date.parse(task.remind_at)
				if (Number.isNaN(remindAt) || remindAt > at.getTime()) continue
				await store.markReminded(task.id, at)
				alerts.push({
					kind: 'reminder',
					id: task.id,
					title: task.title,
					due: task.due ?? null,
					priority: task.priority,
					at: toLocalIso(at),
					message: `到期提醒：${task.title}`,
				})
			}

			// 2. Overdue escalation, gated by the tightened repeat interval.
			for (const task of state.tasks) {
				if (!isOpenTask(task)) continue
				if (task.due === null || task.due === undefined) continue
				const dueAt = Date.parse(task.due)
				if (Number.isNaN(dueAt) || dueAt > at.getTime()) continue
				const count = Number.isInteger(task.escalate_count) ? task.escalate_count : 0
				const waitMinutes = count === 0
					? 0
					: ESCALATION_INTERVALS_MIN[Math.min(count - 1, ESCALATION_INTERVALS_MIN.length - 1)]
				const base = count === 0 ? dueAt : Date.parse(task.last_alert_at ?? task.due)
				if (Number.isNaN(base)) continue
				if (at.getTime() < base + waitMinutes * 60_000) continue
				const updated = await store.escalateTask(task.id, at)
				alerts.push({
					kind: 'escalate',
					id: task.id,
					title: task.title,
					due: task.due,
					priority: updated?.task?.priority ?? task.priority,
					at: toLocalIso(at),
					message: `逾期升级：${task.title}（${task.priority} → ${updated?.task?.priority ?? task.priority}）`,
				})
			}

			// 3. Recurrence catch-up.
			const spawned = await store.spawnMissedRecurrence()
			for (const child of spawned) {
				alerts.push({
					kind: 'recurrence',
					id: child.id,
					title: child.title,
					due: child.due ?? null,
					priority: child.priority,
					at: toLocalIso(at),
					message: `周期任务下一实例：${child.title}（${child.due ?? '无截止'}）`,
				})
			}

			// 4. Daily snapshot.
			await store.ensureDailySnapshot()

			lastAlerts = alerts
			lastRunAt = toLocalIso(at)
			lastError = null
			return { alerts, ran_at: lastRunAt, conflict }
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error)
			lastRunAt = toLocalIso(now())
			logger?.error?.(`task-hub: 巡检失败：${lastError}`)
			throw error
		} finally {
			running = false
		}
	}

	/**
	 * Snapshot of the last pass, for `/patrol` diagnostics.
	 * @returns {{last_run_at: string|null, last_error: string|null, alerts: object[]}} the state.
	 */
	function state() {
		return { last_run_at: lastRunAt, last_error: lastError, alerts: lastAlerts }
	}

	return { run, state }
}
