/**
 * Recurrence rules: phrase parsing, the next-occurrence search (including the
 * weekend gap and month-end clamping) and rule formatting.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
	addDays,
	clockText,
	extractClock,
	firstOccurrence,
	formatRule,
	isoWeekday,
	nextOccurrence,
	parseEveryRule,
	startOfIsoWeek,
} from '../lib/recurrence.js'
import { toLocalIso } from '../lib/timeparse.js'

const FRIDAY = new Date(2026, 10, 27, 10, 0, 0) // 2026-11-27 is a Friday

/** @param {...number} parts - local date parts. @returns {string} */
function iso(...parts) {
	const [year, month, day, hour, minute] = parts
	return toLocalIso(new Date(year, month - 1, day, hour ?? 0, minute ?? 0, 0, 0))
}

test('parseEveryRule recognizes the shapes the user types', () => {
	assert.deepEqual(parseEveryRule('每天'), { kind: 'daily', time: '18:00', text: '每天' })
	assert.deepEqual(parseEveryRule('每日 9点'), { kind: 'daily', time: '09:00', text: '每日 9点' })
	assert.deepEqual(parseEveryRule('工作日18点'), { kind: 'weekdays', time: '18:00', text: '工作日18点' })
	assert.deepEqual(parseEveryRule('工作日'), { kind: 'weekdays', time: '18:00', text: '工作日' })

	const weekly = parseEveryRule('每周一三五')
	assert.equal(weekly.kind, 'weekly')
	assert.deepEqual(weekly.weekdays, [1, 3, 5])

	const separated = parseEveryRule('每周一、三、五 19:30')
	assert.deepEqual(separated.weekdays, [1, 3, 5])
	assert.equal(separated.time, '19:30')

	const single = parseEveryRule('每周日')
	assert.deepEqual(single.weekdays, [7])

	const monthly = parseEveryRule('每月5号 09:00')
	assert.equal(monthly.kind, 'monthly')
	assert.equal(monthly.day, 5)
	assert.equal(monthly.time, '09:00')
})

test('parseEveryRule returns null for a one-shot phrase', () => {
	for (const text of ['周五18点', '明天', '2026-12-01', '', null, undefined]) {
		assert.equal(parseEveryRule(text), null, String(text))
	}
})

test('每周 without weekdays uses the reference weekday', () => {
	const rule = parseEveryRule('每周', { now: FRIDAY })
	assert.equal(rule.kind, 'weekly')
	assert.deepEqual(rule.weekdays, [5])
})

test('nextOccurrence is strictly after the reference instant', () => {
	const daily = parseEveryRule('每天18点')
	assert.equal(toLocalIso(nextOccurrence(daily, new Date(2026, 10, 27, 17, 0, 0))), iso(2026, 11, 27, 18, 0))
	assert.equal(toLocalIso(nextOccurrence(daily, new Date(2026, 10, 27, 18, 0, 0))), iso(2026, 11, 28, 18, 0))
	assert.equal(toLocalIso(firstOccurrence(daily, new Date(2026, 10, 27, 18, 0, 0))), iso(2026, 11, 27, 18, 0))
})

test('工作日 skips the weekend', () => {
	const weekdays = parseEveryRule('工作日18点')
	assert.equal(toLocalIso(nextOccurrence(weekdays, new Date(2026, 10, 27, 19, 0, 0))), iso(2026, 11, 30, 18, 0))
	assert.equal(toLocalIso(nextOccurrence(weekdays, new Date(2026, 10, 28, 9, 0, 0))), iso(2026, 11, 30, 18, 0))
})

test('weekly rules pick the next listed weekday', () => {
	const weekly = parseEveryRule('每周一三五 18点')
	assert.equal(toLocalIso(nextOccurrence(weekly, new Date(2026, 10, 27, 10, 0, 0))), iso(2026, 11, 27, 18, 0))
	assert.equal(toLocalIso(nextOccurrence(weekly, new Date(2026, 10, 27, 18, 0, 0))), iso(2026, 11, 30, 18, 0))
	assert.equal(toLocalIso(nextOccurrence(weekly, new Date(2026, 10, 30, 18, 0, 0))), iso(2026, 12, 2, 18, 0))
})

test('monthly rules clamp the day to the month length', () => {
	const monthly = parseEveryRule('每月31号 09:00')
	assert.equal(toLocalIso(nextOccurrence(monthly, new Date(2026, 0, 31, 10, 0, 0))), iso(2026, 2, 28, 9, 0))
	const fifth = parseEveryRule('每月5号 09:00')
	assert.equal(toLocalIso(nextOccurrence(fifth, new Date(2026, 10, 27, 10, 0, 0))), iso(2026, 12, 5, 9, 0))
})

test('formatRule renders a readable phrase', () => {
	assert.equal(formatRule(parseEveryRule('每天')), '每天 18:00')
	assert.equal(formatRule(parseEveryRule('工作日18点')), '工作日 18:00')
	assert.equal(formatRule(parseEveryRule('每周一三五')), '每周一三五 18:00')
	assert.equal(formatRule(parseEveryRule('每月5号 09:00')), '每月5号 09:00')
	assert.equal(formatRule(null), '')
})

test('date helpers use ISO weekdays and calendar arithmetic', () => {
	assert.equal(isoWeekday(new Date(2026, 10, 27)), 5)
	assert.equal(isoWeekday(new Date(2026, 10, 29)), 7)
	assert.equal(isoWeekday(new Date(2026, 10, 30)), 1)
	assert.equal(toLocalIso(startOfIsoWeek(new Date(2026, 10, 27, 10, 0, 0))), iso(2026, 11, 23, 0, 0))
	assert.equal(toLocalIso(addDays(new Date(2026, 10, 27, 10, 0, 0), 5)), iso(2026, 12, 2, 10, 0))
	// Month and year boundaries are handled by the calendar, not by milliseconds.
	assert.equal(toLocalIso(addDays(new Date(2026, 11, 31, 10, 0, 0), 1)), iso(2027, 1, 1, 10, 0))
})

test('clock helpers parse and normalize times', () => {
	assert.deepEqual(extractClock('18:30'), { hour: 18, minute: 30, index: 0, length: 5 })
	assert.deepEqual(extractClock('9点'), { hour: 9, minute: 0, index: 0, length: 2 })
	assert.deepEqual(extractClock('9点半'), { hour: 9, minute: 30, index: 0, length: 3 })
	assert.equal(extractClock('没有时间'), null)
	assert.equal(clockText({ hour: 9, minute: 5 }), '09:05')
})

test('a rule with no occurrence in range throws instead of hanging', () => {
	assert.throws(() => nextOccurrence({ kind: 'weekly', weekdays: [], time: '18:00' }, FRIDAY), /no occurrence/)
	assert.throws(() => nextOccurrence(null, FRIDAY), /parsed rule/)
})
