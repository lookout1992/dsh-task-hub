/**
 * Chinese time-text parsing for task-hub.
 *
 * Turns what the user actually types ("周五18点", "30分钟后", "下周二前",
 * "工作日18点") into an absolute `due` instant plus, when the phrase is
 * recurring, a parsed `every` rule. Everything is local-time arithmetic; the
 * returned instants carry the machine's UTC offset so the JSON file stays
 * readable across machines.
 *
 * Pure functions: `now` is injectable so tests never depend on the wall clock.
 */

import { parseEveryRule, formatRule, firstOccurrence, startOfIsoWeek, addDays, startOfDay, extractClock, applyPeriod, clockText } from './recurrence.js'

/** Default end-of-work hour used when a phrase names no time. */
export const DEFAULT_HOUR = 18
/** Default minute used when a phrase names no time. */
export const DEFAULT_MINUTE = 0

/** Pad a number to two digits. @param {number} value - integer. @returns {string} */
const pad = (value) => String(value).padStart(2, '0')

/**
 * Render a date as an offset-qualified ISO-8601 local timestamp
 * (`2026-11-28T18:00+08:00`), which is what `tasks.json` stores.
 * @param {Date|string} value - the instant.
 * @returns {string|null} the timestamp, or null for an invalid input.
 */
export function toLocalIso(value) {
	const date = value instanceof Date ? value : new Date(value)
	if (Number.isNaN(date.getTime())) return null
	const offsetMinutes = -date.getTimezoneOffset()
	const sign = offsetMinutes >= 0 ? '+' : '-'
	const abs = Math.abs(offsetMinutes)
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/**
 * Build a local date at one clock time.
 * @param {Date} day - day whose calendar date is used.
 * @param {number} hour - 0–23.
 * @param {number} minute - 0–59.
 * @returns {Date} the instant.
 */
function atClock(day, hour, minute) {
	return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute, 0, 0)
}

/**
 * A clock implied by a bare period word ("明天中午" means 12:00).
 * @param {string} text - the phrase.
 * @returns {{hour: number, minute: number}|null} the implied clock, or null.
 */
function periodClock(text) {
	if (/中午/.test(text)) return { hour: 12, minute: 0 }
	if (/凌晨/.test(text)) return { hour: 0, minute: 0 }
	if (/(?:晚上|今晚|明晚|夜里|夜间)/.test(text)) return { hour: 20, minute: 0 }
	if (/傍晚/.test(text)) return { hour: 18, minute: 0 }
	if (/(?:下午|午后)/.test(text)) return { hour: 14, minute: 0 }
	if (/(?:早上|早晨|上午|明早|今早)/.test(text)) return { hour: 9, minute: 0 }
	return null
}

/**
 * Read the clock a phrase names, falling back to the end-of-work default.
 * @param {string} text - the phrase.
 * @param {{hour?: number, minute?: number}} defaults - fallback clock.
 * @returns {{hour: number, minute: number, specified: boolean}} the clock.
 */
function clockOf(text, defaults) {
	const found = extractClock(text)
	if (found === null) {
		const implied = periodClock(text)
		if (implied !== null) return { ...implied, specified: false }
		return { hour: defaults.hour ?? DEFAULT_HOUR, minute: defaults.minute ?? DEFAULT_MINUTE, specified: false }
	}
	const hour = applyPeriod(text, found.hour)
	const minute = found.minute
	if (hour > 23 || minute > 59) return { hour: defaults.hour ?? DEFAULT_HOUR, minute: defaults.minute ?? DEFAULT_MINUTE, specified: false }
	return { hour, minute, specified: true }
}

/**
 * Match one weekday expression and resolve its calendar day.
 * @param {string} text - the phrase.
 * @param {Date} now - reference instant.
 * @returns {{day: Date, anchored: boolean, text: string}|null} the calendar day, whether the week is anchored to a named week, and the matched text.
 */
function matchWeekday(text, now) {
	const match = /(下下|下|这|本)?\s*(?:周|星期|礼拜)\s*([一二三四五六日天七])/.exec(text)
	if (match === null) return null
	const prefix = match[1]
	const target = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7, 七: 7 }[match[2]]
	if (target === undefined) return null
	const mondayThisWeek = startOfIsoWeek(now)
	if (prefix === '下下') return { day: addDays(mondayThisWeek, 14 + target - 1), anchored: true, text: match[0] }
	if (prefix === '下') return { day: addDays(mondayThisWeek, 7 + target - 1), anchored: true, text: match[0] }
	// "周五" / "这周五": the next occurrence of that weekday, today included.
	let day = addDays(mondayThisWeek, target - 1)
	if (startOfDay(day).getTime() < startOfDay(now).getTime()) day = addDays(day, 7)
	return { day, anchored: prefix === '这' || prefix === '本', text: match[0] }
}

/**
 * Parse one time phrase.
 *
 * @param {string} text - free text such as `周五18点`, `30分钟后`, `下周二前`, `明天`, `2026-12-01`, `工作日18点`.
 * @param {{now?: Date, hour?: number, minute?: number}} [options] - reference instant and default clock.
 * @returns {{at: Date|null, iso: string|null, rule: object|null, before: boolean, matched: string|null}} the parsed result.
 */
export function parseTimeText(text, options = {}) {
	const now = options.now === undefined ? new Date() : new Date(options.now)
	const raw = typeof text === 'string' ? text.trim() : ''
	if (raw.length === 0) return { at: null, iso: null, rule: null, before: false, matched: null }

	const rule = parseEveryRule(raw, { now })
	if (rule !== null) {
		const at = firstOccurrence(rule, now)
		return { at, iso: toLocalIso(at), rule, before: false, matched: formatRule(rule) }
	}

	const before = /(前|之前)\s*$/.test(raw)
	const clock = clockOf(raw, options)

	// Relative offsets: 30分钟后 / 2小时后 / 3天后 / 一周后 / 半小时后.
	const relative = /(半|[\d.]+)\s*(分钟|分|小时|钟头|天|日|周|个?月)\s*(?:后|以后|之后)/.exec(raw)
	if (relative !== null) {
		const amount = relative[1] === '半' ? 0.5 : Number(relative[1])
		if (Number.isFinite(amount)) {
			const unit = relative[2]
			let at
			if (unit === '分钟' || unit === '分') at = new Date(now.getTime() + amount * 60_000)
			else if (unit === '小时' || unit === '钟头') at = new Date(now.getTime() + amount * 3_600_000)
			else if (unit === '天' || unit === '日') at = atClock(addDays(now, amount), clock.hour, clock.minute)
			else if (unit === '周' || unit === '个周') at = atClock(addDays(now, amount * 7), clock.hour, clock.minute)
			else at = new Date(now.getFullYear(), now.getMonth() + amount, now.getDate(), clock.hour, clock.minute, 0, 0)
			return { at, iso: toLocalIso(at), rule: null, before, matched: relative[0] }
		}
	}

	// Absolute date: 2026-12-01 / 2026/12/1.
	const isoDate = /(\d{4})\s*[-/.]\s*(\d{1,2})\s*[-/.]\s*(\d{1,2})/.exec(raw)
	if (isoDate !== null) {
		const year = Number(isoDate[1])
		const month = Number(isoDate[2]) - 1
		const day = Number(isoDate[3])
		const at = new Date(year, month, day, clock.hour, clock.minute, 0, 0)
		if (!Number.isNaN(at.getTime())) return { at, iso: toLocalIso(at), rule: null, before, matched: isoDate[0] }
	}

	// Month/day without a year: 12月1日 (rolls to next year when already past).
	const monthDay = /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/.exec(raw)
	if (monthDay !== null) {
		const month = Number(monthDay[1]) - 1
		const day = Number(monthDay[2])
		let at = new Date(now.getFullYear(), month, day, clock.hour, clock.minute, 0, 0)
		if (at.getTime() <= now.getTime() - 86_400_000) at = new Date(now.getFullYear() + 1, month, day, clock.hour, clock.minute, 0, 0)
		if (!Number.isNaN(at.getTime())) return { at, iso: toLocalIso(at), rule: null, before, matched: monthDay[0] }
	}

	// Relative day words.
	const dayWords = [
		{ re: /大后天/, offset: 3 },
		{ re: /后天/, offset: 2 },
		{ re: /(?:明天|明日|明晚|明早)/, offset: 1 },
		{ re: /(?:今天|今日|今晚|今早)/, offset: 0 },
	]
	for (const entry of dayWords) {
		const match = entry.re.exec(raw)
		if (match === null) continue
		let at = atClock(addDays(now, entry.offset), clock.hour, clock.minute)
		// An explicit clock that already passed rolls to the next day.
		if (clock.specified && at.getTime() <= now.getTime() && entry.offset <= 0) at = addDays(at, 1)
		return { at, iso: toLocalIso(at), rule: null, before, matched: match[0] }
	}

	// Weekday words: 周五 / 星期五 / 下周二 / 这周五.
	const weekday = matchWeekday(raw, now)
	if (weekday !== null) {
		let at = atClock(weekday.day, clock.hour, clock.minute)
		if (clock.specified && at.getTime() <= now.getTime() && !weekday.anchored) at = addDays(at, 7)
		return { at, iso: toLocalIso(at), rule: null, before, matched: weekday.text }
	}

	// Bare clock today: 18点 / 下午6点 / 9点半 (a passed clock rolls to tomorrow).
	if (clock.specified) {
		let at = atClock(now, clock.hour, clock.minute)
		if (at.getTime() <= now.getTime()) at = addDays(at, 1)
		return { at, iso: toLocalIso(at), rule: null, before, matched: clockText(clock) }
	}

	return { at: null, iso: null, rule: null, before: false, matched: null }
}

/**
 * Parse only the recurrence half of a phrase.
 * @param {string} text - the phrase.
 * @param {{now?: Date}} [options] - reference instant.
 * @returns {object|null} the parsed rule, or null.
 */
export function parseEvery(text, options = {}) {
	return parseEveryRule(text, options)
}
