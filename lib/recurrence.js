/**
 * Recurrence rules for task-hub.
 *
 * One `every` phrase ("每天", "工作日18点", "每周一三五", "每月5号 09:00") is
 * parsed into a plain-JSON rule that is cached on the task as `every_parsed`,
 * and a rule plus a reference instant yield the next occurrence.
 *
 * Pure functions only: no I/O, no configuration, no clock read unless the
 * caller omits `now`. Weekdays are stored ISO-style (Monday = 1 … Sunday = 7)
 * so they survive JSON round-trips without the `Date.getDay()` 0-means-Sunday
 * trap.
 */

/** Default clock time when an `every` phrase names no time of day. */
export const DEFAULT_EVERY_TIME = '18:00'

/** Chinese weekday characters mapped to ISO weekday numbers. */
const WEEKDAY_CHARS = Object.freeze({
	一: 1,
	二: 2,
	三: 3,
	四: 4,
	五: 5,
	六: 6,
	日: 7,
	天: 7,
	七: 7,
	'1': 1,
	'2': 2,
	'3': 3,
	'4': 4,
	'5': 5,
	'6': 6,
	'7': 7,
})

/** Weekday names for `formatRule`. */
const WEEKDAY_NAMES = Object.freeze(['', '一', '二', '三', '四', '五', '六', '日'])

/** Upper bound for the day-by-day search in {@link nextOccurrence}. */
const MAX_SEARCH_DAYS = 800

/**
 * ISO weekday of a date (Monday = 1 … Sunday = 7).
 * @param {Date} date - any date.
 * @returns {number} 1 through 7.
 */
export function isoWeekday(date) {
	const day = date.getDay()
	return day === 0 ? 7 : day
}

/**
 * Midnight of the same local day.
 * @param {Date} date - any date.
 * @returns {Date} a new date at 00:00 local time.
 */
export function startOfDay(date) {
	return new Date(date.getFullYear(), date.getMonth(), date.getDate())
}

/**
 * Add whole days in local time (calendar arithmetic, not milliseconds).
 * @param {Date} date - base date.
 * @param {number} days - days to add, may be negative.
 * @returns {Date} a new date.
 */
export function addDays(date, days) {
	return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, date.getHours(), date.getMinutes(), date.getSeconds(), date.getMilliseconds())
}

/**
 * Monday of the ISO week containing `date`, at midnight.
 * @param {Date} date - any date.
 * @returns {Date} a new date.
 */
export function startOfIsoWeek(date) {
	return addDays(startOfDay(date), -(isoWeekday(date) - 1))
}

/** Number of days in a month. @param {number} year - full year. @param {number} monthIndex - 0-based month. @returns {number} 28–31. */
function daysInMonth(year, monthIndex) {
	return new Date(year, monthIndex + 1, 0).getDate()
}

/**
 * Extract a clock time from a phrase.
 * @param {string} text - phrase that may contain "18点", "18:30", "9点半", "下午6点".
 * @returns {{hour: number, minute: number, index: number, length: number}|null} the clock, or null.
 */
export function extractClock(text) {
	const colon = /(\d{1,2})\s*[:：]\s*(\d{2})/.exec(text)
	if (colon !== null) {
		return { hour: Number(colon[1]), minute: Number(colon[2]), index: colon.index, length: colon[0].length }
	}
	const dian = /(\d{1,2})\s*点\s*(半|(\d{1,2})\s*分?)?/.exec(text)
	if (dian === null) return null
	const hour = Number(dian[1])
	const minute = dian[2] === '半' ? 30 : dian[3] === undefined ? 0 : Number(dian[3])
	return { hour, minute, index: dian.index, length: dian[0].length }
}

/**
 * Apply a Chinese period word ("下午", "晚上", "上午") to an hour.
 * @param {string} text - full phrase.
 * @param {number} hour - parsed hour, 0–23.
 * @returns {number} adjusted hour, 0–23.
 */
export function applyPeriod(text, hour) {
	const period = /(凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里|午夜)/.exec(text)
	if (period === null) return hour
	const word = period[1]
	if (word === '凌晨' || word === '午夜') return hour === 12 ? 0 : hour
	if (word === '早上' || word === '早晨' || word === '上午') return hour === 12 ? 0 : hour
	if (word === '中午') return hour < 11 ? hour + 12 : hour
	// 下午 / 傍晚 / 晚上 / 夜里
	if (hour >= 1 && hour < 12) return hour + 12
	return hour
}

/**
 * Normalize a clock into `HH:MM`.
 * @param {{hour: number, minute: number}} clock - parsed clock.
 * @returns {string} zero-padded `HH:MM`.
 */
export function clockText(clock) {
	return `${String(clock.hour).padStart(2, '0')}:${String(clock.minute).padStart(2, '0')}`
}

/** Parse `HH:MM` back into a clock object. @param {string} value - `HH:MM`. @returns {{hour: number, minute: number}} */
function clockFromText(value) {
	const [hour, minute] = value.split(':')
	return { hour: Number(hour), minute: Number(minute) }
}

/**
 * Parse one `every` phrase into a cacheable rule.
 *
 * Recognized shapes: `每天` / `每日`, `工作日`, `每周一三五`,
 * `每周五`, `每周` (weekday of `now`), `每月5号`, each optionally followed by a
 * time of day (`18点`, `18:30`, `下午6点`); the time defaults to 18:00.
 *
 * @param {string} text - the phrase typed by the user.
 * @param {{now?: Date}} [options] - reference instant for phrases that need one.
 * @returns {{kind: 'daily'|'weekdays'|'weekly'|'monthly', time: string, weekdays?: number[], day?: number, text: string}|null} the rule, or null when `text` names no recurrence.
 */
export function parseEveryRule(text, options = {}) {
	if (typeof text !== 'string') return null
	const source = text.trim()
	if (source.length === 0) return null
	const now = options.now === undefined ? new Date() : new Date(options.now)
	const clock = extractClock(source)
	const hour = clock === null ? Number(DEFAULT_EVERY_TIME.split(':')[0]) : applyPeriod(source, clock.hour)
	const minute = clock === null ? Number(DEFAULT_EVERY_TIME.split(':')[1]) : clock.minute
	if (hour > 23 || minute > 59) return null
	const time = clockText({ hour, minute })
	const base = { time, text: source }

	if (/每月|每个月/.test(source)) {
		const dayMatch = /(\d{1,2})\s*[号日]/.exec(source)
		const day = dayMatch === null ? 1 : Number(dayMatch[1])
		if (day < 1 || day > 31) return null
		return { ...base, kind: 'monthly', day }
	}
	if (/工作日|周一到周五|周一至周五/.test(source)) {
		return { ...base, kind: 'weekdays' }
	}
	if (/每天|每日|天天/.test(source)) {
		return { ...base, kind: 'daily' }
	}
	const weekly = /每(?:周|星期|礼拜)\s*([一二三四五六日天七1-7、,，和\s]+)/.exec(source)
	if (weekly !== null) {
		const tail = source.slice(weekly.index + weekly[0].length)
		// "每周一次" / "每周三次" name a frequency, not weekdays.
		const frequencyOnly = weekly[1].replace(/[\s、,，和]/g, '') === '一' && /^次/.test(tail.trim())
		const weekdays = frequencyOnly
			? [isoWeekday(now)]
			: [...new Set(weekly[1].replace(/[\s、,，和]/g, '').split('').map(char => WEEKDAY_CHARS[char]).filter(day => day !== undefined))]
		if (weekdays.length === 0) return null
		weekdays.sort((a, b) => a - b)
		return { ...base, kind: 'weekly', weekdays }
	}
	if (/每(?:周|星期|礼拜)/.test(source)) {
		return { ...base, kind: 'weekly', weekdays: [isoWeekday(now)] }
	}
	return null
}

/**
 * Render a rule back into a readable phrase (used by tool output and tests).
 * @param {object} rule - a parsed rule.
 * @returns {string} the phrase, e.g. `每周一三五 18:00`.
 */
export function formatRule(rule) {
	if (rule === null || rule === undefined) return ''
	if (rule.kind === 'daily') return `每天 ${rule.time}`
	if (rule.kind === 'weekdays') return `工作日 ${rule.time}`
	if (rule.kind === 'weekly') {
		const days = (rule.weekdays ?? []).map(day => WEEKDAY_NAMES[day] ?? '').join('')
		return `每周${days} ${rule.time}`
	}
	if (rule.kind === 'monthly') return `每月${rule.day}号 ${rule.time}`
	return ''
}

/** Whether one calendar day matches a rule. @param {object} rule - parsed rule. @param {Date} date - candidate day. @returns {boolean} */
function dayMatches(rule, date) {
	if (rule.kind === 'daily') return true
	if (rule.kind === 'weekdays') {
		const weekday = isoWeekday(date)
		return weekday >= 1 && weekday <= 5
	}
	if (rule.kind === 'weekly') return (rule.weekdays ?? []).includes(isoWeekday(date))
	return false
}

/**
 * Next occurrence of a rule strictly after `from` (or at it when inclusive).
 *
 * `from` is truncated to the minute so repeated calls with the same task
 * always agree.
 *
 * @param {object} rule - a rule returned by {@link parseEveryRule}.
 * @param {Date|string} from - reference instant.
 * @param {{inclusive?: boolean}} [options] - include an occurrence exactly at `from`.
 * @returns {Date} the next occurrence.
 */
export function nextOccurrence(rule, from, options = {}) {
	if (rule === null || rule === undefined) throw new Error('nextOccurrence: a parsed rule is required')
	const reference = from instanceof Date ? new Date(from) : new Date(from)
	if (Number.isNaN(reference.getTime())) throw new Error('nextOccurrence: invalid reference instant')
	const inclusive = options.inclusive === true
	const clock = clockFromText(rule.time ?? DEFAULT_EVERY_TIME)

	const after = (candidate) => (inclusive ? candidate.getTime() >= reference.getTime() : candidate.getTime() > reference.getTime())

	if (rule.kind === 'monthly') {
		const day = Math.min(rule.day ?? 1, 31)
		for (let monthOffset = 0; monthOffset <= 24; monthOffset++) {
			const year = reference.getFullYear()
			const month = reference.getMonth() + monthOffset
			const lastDay = daysInMonth(year, month)
			const candidate = new Date(year, month, Math.min(day, lastDay), clock.hour, clock.minute, 0, 0)
			if (after(candidate)) return candidate
		}
		throw new Error(`nextOccurrence: no occurrence within 24 months for ${formatRule(rule)}`)
	}

	const start = startOfDay(reference)
	for (let offset = 0; offset <= MAX_SEARCH_DAYS; offset++) {
		const day = addDays(start, offset)
		if (!dayMatches(rule, day)) continue
		const candidate = new Date(day.getFullYear(), day.getMonth(), day.getDate(), clock.hour, clock.minute, 0, 0)
		if (after(candidate)) return candidate
	}
	throw new Error(`nextOccurrence: no occurrence within ${MAX_SEARCH_DAYS} days for ${formatRule(rule)}`)
}

/**
 * The first occurrence at or after `from` — the `due` of a newly created
 * recurring task.
 * @param {object} rule - parsed rule.
 * @param {Date|string} [from] - reference instant, defaults to now.
 * @returns {Date} the first occurrence.
 */
export function firstOccurrence(rule, from = new Date()) {
	return nextOccurrence(rule, from, { inclusive: true })
}
