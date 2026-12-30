/**
 * Chinese time-text parsing: the cases the user actually types, all pinned to a
 * Friday 2026-11-27 10:00 local reference so the suite never depends on the
 * wall clock. Expectations are built with `toLocalIso(new Date(...))`, so the
 * suite passes in any time zone.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { parseTimeText, toLocalIso, DEFAULT_HOUR } from '../lib/timeparse.js'
import { parseEveryRule } from '../lib/recurrence.js'

const NOW = new Date(2026, 10, 27, 10, 0, 0) // Friday 10:00

/** Parse against the fixed reference. @param {string} text - phrase. @returns {object} */
function parse(text) {
	return parseTimeText(text, { now: NOW })
}

/** Expected ISO for a local date. @param {...number} parts - year, month, day, hour, minute. @returns {string} */
function iso(...parts) {
	const [year, month, day, hour, minute] = parts
	return toLocalIso(new Date(year, month - 1, day, hour, minute ?? 0, 0, 0))
}

test('周五18点 lands on today at 18:00', () => {
	const result = parse('周五18点')
	assert.equal(result.iso, iso(2026, 11, 27, 18, 0))
	assert.equal(result.rule, null)
	assert.equal(result.before, false)
})

test('周五18点 spoken after 18:00 rolls to next Friday', () => {
	const result = parseTimeText('周五18点', { now: new Date(2026, 10, 27, 19, 0, 0) })
	assert.equal(result.iso, iso(2026, 12, 4, 18, 0))
})

test('30分钟后 is a relative offset', () => {
	const result = parse('30分钟后')
	assert.equal(result.iso, iso(2026, 11, 27, 10, 30))
})

test('2小时后 and 3天后', () => {
	assert.equal(parse('2小时后').iso, iso(2026, 11, 27, 12, 0))
	assert.equal(parse('3天后').iso, iso(2026, 11, 30, 18, 0))
	assert.equal(parse('半小时后').iso, iso(2026, 11, 27, 10, 30))
})

test('下周二前 anchors the next ISO week and marks "before"', () => {
	const result = parse('下周二前')
	assert.equal(result.iso, iso(2026, 12, 1, 18, 0))
	assert.equal(result.before, true)
})

test('这周五 is anchored to this week', () => {
	assert.equal(parse('这周五 18点').iso, iso(2026, 11, 27, 18, 0))
	assert.equal(parse('下下周一').iso, iso(2026, 12, 7, 18, 0))
})

test('工作日18点 yields a weekdays rule and its first occurrence', () => {
	const result = parse('工作日18点')
	assert.equal(result.iso, iso(2026, 11, 27, 18, 0))
	assert.deepEqual(result.rule, { kind: 'weekdays', time: '18:00', text: '工作日18点' })
	assert.equal(result.matched, '工作日 18:00')
})

test('每周一三五 yields a weekly rule with ISO weekdays', () => {
	const result = parse('每周一三五')
	assert.deepEqual(result.rule.kind, 'weekly')
	assert.deepEqual(result.rule.weekdays, [1, 3, 5])
	assert.equal(result.iso, iso(2026, 11, 27, 18, 0))
})

test('每天 with no clock uses the end-of-work default', () => {
	const result = parse('每天')
	assert.equal(result.rule.kind, 'daily')
	assert.equal(result.rule.time, `${String(DEFAULT_HOUR).padStart(2, '0')}:00`)
})

test('今天 with a clock that already passed rolls to tomorrow', () => {
	assert.equal(parse('今天9点').iso, iso(2026, 11, 28, 9, 0))
	assert.equal(parse('9点').iso, iso(2026, 11, 28, 9, 0))
	assert.equal(parse('今天18点').iso, iso(2026, 11, 27, 18, 0))
})

test('明天 / 后天 / 大后天 use the default clock', () => {
	assert.equal(parse('明天').iso, iso(2026, 11, 28, 18, 0))
	assert.equal(parse('明天10点').iso, iso(2026, 11, 28, 10, 0))
	assert.equal(parse('后天早上9点半').iso, iso(2026, 11, 29, 9, 30))
	assert.equal(parse('大后天').iso, iso(2026, 11, 30, 18, 0))
})

test('absolute dates keep their own clock and default to 18:00', () => {
	assert.equal(parse('2026-12-01').iso, iso(2026, 12, 1, 18, 0))
	assert.equal(parse('2026/12/1 10:30').iso, iso(2026, 12, 1, 10, 30))
	assert.equal(parse('12月5日').iso, iso(2026, 12, 5, 18, 0))
	// A month/day already gone this year rolls to next year.
	assert.equal(parse('1月5日').iso, iso(2027, 1, 5, 18, 0))
})

test('afternoon/evening period words shift the hour', () => {
	assert.equal(parse('下午6点').iso, iso(2026, 11, 27, 18, 0))
	assert.equal(parse('晚上8点半').iso, iso(2026, 11, 27, 20, 30))
	assert.equal(parse('上午10点').iso, iso(2026, 11, 28, 10, 0))
	assert.equal(parse('明天中午').iso, iso(2026, 11, 28, 12, 0))
})

test('unparseable text returns null instead of guessing', () => {
	for (const text of ['', '   ', '某个时候', '尽快', '看情况']) {
		const result = parse(text)
		assert.equal(result.at, null, text)
		assert.equal(result.iso, null, text)
		assert.equal(result.rule, null, text)
	}
})

test('a recurring phrase never becomes a one-shot rule', () => {
	const result = parse('每周一三五')
	assert.equal(result.rule.kind, 'weekly')
	assert.equal(parseEveryRule('周五18点'), null)
})

test('toLocalIso emits an offset-qualified, minute-precision timestamp', () => {
	const text = toLocalIso(new Date(2026, 0, 2, 3, 4, 0, 0))
	assert.match(text, /^2026-01-02T03:04[+-]\d{2}:\d{2}$/)
	assert.equal(toLocalIso('not-a-date'), null)
})
