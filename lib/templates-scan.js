/**
 * Experience-template scanning (read-only) and applying.
 *
 * Candidates come from three local sources:
 *   ① skill METHODOLOGY sections (`<DSH_HOME>\skills\*\SKILL.md`) and the
 *     methodology notes next to them (`项目方法论\*.md`, `知识库\**\METHODOLOGY*`),
 *   ② keyword buckets of the open tasks of one project kind (chip-flow words),
 *   ③ the `lesson` of finished tasks (one template per project kind).
 *
 * Scanning NEVER writes: it only reads markdown and returns candidates that the
 * user reviews before {@link applyTemplateCandidates} persists them.
 */

import { readdir as readdirDefault, readFile as readFileDefault } from 'node:fs/promises'
import path from 'node:path'

import { toLocalIso } from './timeparse.js'

/** Chip-flow keywords used to bucket historical titles. */
export const FLOW_KEYWORDS = Object.freeze([
	'开题', '基线', '综合', 'Lint', 'CDC', 'SDC', '约束', 'PnR', '布局布线', 'STA', '时序', '签核',
	'交接', 'ECO', 'DFT', '覆盖率', '验证', '仿真', '回归', '功耗', '面积', 'DRC', 'LVS', '功耗分析',
	'buglist', '需求', '报告', '评审', 'review',
])

/** Project kinds the scanner knows about. */
export const TEMPLATE_KINDS = Object.freeze(['company-project', 'company-misc', 'personal'])

/** Items per bucket and per lesson template. */
export const BUCKET_ITEM_LIMIT = 5

/** Minimum lesson length that becomes a candidate. */
export const LESSON_MIN_LENGTH = 8

/** Hard cap on the markdown files a single scan will open. */
const MAX_FILES = 2000

/** Directories whose own markdown files may use plain bullets as steps. */
export const BULLET_DIR_NAMES = Object.freeze(['项目方法论'])

/** Heading that starts a methodology section. */
const METHODOLOGY_HEADING = /^#{1,6}\s*.*methodology.*$/i

/** Section headings whose list items are also treated as steps. */
const STEP_HEADING = /^#{1,6}\s*.*(步骤|流程|清单|checklist|steps?)/i

/** Any markdown heading. */
const ANY_HEADING = /^#{1,6}\s/

/** Numbered list item: `1. xxx` / `2、xxx` / `3) xxx`. */
const NUMBERED_ITEM = /^\s*\d+[.、)）]\s+(\S.*)$/

/** Task-list item: `- [ ] xxx` / `* [x] xxx`. */
const CHECKBOX_ITEM = /^\s*[-*]\s*\[[ xX]\]\s+(\S.*)$/

/**
 * Guess a project kind from a free-form name.
 * @param {string} name - skill / file name.
 * @returns {string} one of the known kinds.
 */
export function guessKind(name) {
	const text = String(name ?? '')
	if (/(chip|ic[-_]|eda|rtl|verilog|sdc|timing|pnr|dft|synthesis|genus|innovus|prime ?time|project|芯片|数字|后端)/i.test(text)) return 'company-project'
	if (/(stock|股票|个人|personal|blog|文章|副业|human|note)/i.test(text)) return 'personal'
	return 'company-misc'
}

/**
 * First line of a multi-line text, collapsed and capped.
 * @param {unknown} text - the text.
 * @param {number} [limit] - character cap.
 * @returns {string} the one-line summary.
 */
export function firstLine(text, limit = 80) {
	return String(text ?? '').replace(/\r\n?/g, '\n').split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, limit)
}

/**
 * Extract the methodology steps of one markdown document.
 *
 * A step is a numbered item, a checkbox item, or a numbered/checkbox item that
 * lives under a "步骤 / 流程 / 清单" heading. With `allowBullets` (used only for
 * the `项目方法论` notes) plain `- item` bullets also count; the leading YAML
 * frontmatter is skipped so tag lists never become steps. Items are deduped and
 * capped.
 *
 * @param {string} text - markdown.
 * @param {{limit?: number, allowBullets?: boolean}} [options] - cap and bullet mode.
 * @returns {Array<{title: string, defaultPriority: string, estimatedDays: number|null}>} the steps.
 */
export function extractMethodologySteps(text, options = {}) {
	const limit = Number.isInteger(options.limit) ? options.limit : 20
	const allowBullets = options.allowBullets === true
	const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
	const steps = []
	const seen = new Set()
	// Skip a leading `---` frontmatter block (its `- tag` lines are not steps).
	let start = 0
	if (lines.length > 1 && lines[0].trim() === '---') {
		const close = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
		if (close > 0) start = close + 1
	}
	let inMethodology = false
	let inStepSection = false
	const collect = (raw) => {
		const title = firstLine(raw.replace(/^\[[ xX]\]\s*/, ''), 120)
		if (title.length < 2 || title.length > 120) return
		const key = title.toLowerCase()
		if (seen.has(key)) return
		seen.add(key)
		steps.push({ title, defaultPriority: 'P1', estimatedDays: null })
	}
	for (const line of lines.slice(start)) {
		if (ANY_HEADING.test(line)) {
			inMethodology = METHODOLOGY_HEADING.test(line)
			inStepSection = STEP_HEADING.test(line)
			continue
		}
		const numbered = NUMBERED_ITEM.exec(line)
		if (numbered !== null && (inMethodology || inStepSection)) {
			collect(numbered[1])
			if (steps.length >= limit) break
			continue
		}
		if (!inMethodology && !inStepSection && !allowBullets) continue
		const checkbox = CHECKBOX_ITEM.exec(line)
		if (checkbox !== null) {
			collect(checkbox[1])
			if (steps.length >= limit) break
			continue
		}
		if (allowBullets && /^\s*[-*]\s+(?!\[)/.test(line)) {
			collect(line.replace(/^\s*[-*]\s+/, ''))
			if (steps.length >= limit) break
		}
	}
	return steps
}

/**
 * Recursively list markdown files under a directory.
 * @param {string} dir - root.
 * @param {{readdir?: Function, limit?: number}} [options] - IO injection and cap.
 * @returns {Promise<string[]>} absolute file paths.
 */
export async function listMarkdownFiles(dir, options = {}) {
	const readdir = options.readdir ?? readdirDefault
	const limit = Number.isInteger(options.limit) ? options.limit : MAX_FILES
	const files = []
	const queue = [dir]
	while (queue.length > 0 && files.length < limit) {
		const current = queue.shift()
		let entries
		try {
			entries = await readdir(current, { withFileTypes: true })
		} catch {
			continue
		}
		for (const entry of entries) {
			if (files.length >= limit) break
			const full = path.join(current, entry.name)
			if (entry.isDirectory()) queue.push(full)
			else if (entry.isFile() && /\.md$/i.test(entry.name)) files.push(full)
		}
	}
	return files
}

/**
 * Resolve which skill directories to scan.
 *
 * A non-empty whitelist keeps only the listed skill names (case-insensitive,
 * `SKILL.md` directories only); an empty/absent whitelist scans every skill.
 *
 * @param {{skillsDir?: string, whitelist?: string[], readdir?: Function}} options - IO and filter.
 * @returns {Promise<{dirs: Array<{name: string, path: string}>, scanned: string[]}>} the directories and their names.
 */
export async function resolveSkillDirs(options = {}) {
	const readdir = options.readdir ?? readdirDefault
	const skillsDir = options.skillsDir
	if (typeof skillsDir !== 'string' || skillsDir.length === 0) return { dirs: [], scanned: [] }
	const whitelist = Array.isArray(options.whitelist)
		? options.whitelist.filter((name) => typeof name === 'string' && name.trim().length > 0).map((name) => name.trim().toLowerCase())
		: []
	let entries
	try {
		entries = await readdir(skillsDir, { withFileTypes: true })
	} catch {
		return { dirs: [], scanned: [] }
	}
	const dirs = []
	for (const entry of entries) {
		if (!entry.isDirectory()) continue
		if (whitelist.length > 0 && !whitelist.includes(entry.name.toLowerCase())) continue
		dirs.push({ name: entry.name, path: path.join(skillsDir, entry.name) })
	}
	dirs.sort((a, b) => a.name.localeCompare(b.name))
	return { dirs, scanned: dirs.map((entry) => entry.name) }
}

/**
 * Candidates from an already resolved skill directory list.
 * @param {Array<{name: string, path: string}>} dirs - skill directories.
 * @param {{readFile?: Function}} [options] - IO.
 * @returns {Promise<object[]>} one candidate per skill with methodology steps.
 */
async function skillCandidatesFrom(dirs, options = {}) {
	const readFile = options.readFile ?? readFileDefault
	const candidates = []
	for (const entry of dirs) {
		const file = path.join(entry.path, 'SKILL.md')
		let text
		try {
			text = await readFile(file, 'utf8')
		} catch {
			continue
		}
		const items = extractMethodologySteps(text)
		if (items.length === 0) continue
		candidates.push({
			name: entry.name,
			kind: guessKind(entry.name),
			sourceRef: `skill:${entry.name}`,
			items,
			evidence: `${file} · ${items.length} 条步骤`,
		})
	}
	return candidates
}

/**
 * Candidates from `<skillsDir>/<skill>/SKILL.md`.
 *
 * @param {{skillsDir?: string, whitelist?: string[], readdir?: Function, readFile?: Function}} options - IO.
 * @returns {Promise<object[]>} one candidate per skill with methodology steps.
 */
export async function scanSkillTemplates(options = {}) {
	const { dirs } = await resolveSkillDirs(options)
	return skillCandidatesFrom(dirs, options)
}

/**
 * Candidates from methodology markdown files.
 *
 * Each configured directory contributes its own `*.md` files (the
 * `项目方法论\*.md` pattern) plus every `METHODOLOGY*` file found deeper in the
 * tree (the `知识库\**\METHODOLOGY*` pattern). Directories are filtered by
 * `methodologyWhitelist` (basename, case-insensitive; empty = all), and plain
 * `- item` bullets only count inside a directory named `项目方法论` so skill
 * documents never leak their prose bullets. A file only becomes a candidate when
 * it actually contains steps.
 *
 * @param {{methodologyDirs?: string[], whitelist?: string[], readdir?: Function, readFile?: Function}} options - IO.
 * @returns {Promise<object[]>} one candidate per qualifying file.
 */
export async function scanMethodologyTemplates(options = {}) {
	const readdir = options.readdir ?? readdirDefault
	const readFile = options.readFile ?? readFileDefault
	const whitelist = Array.isArray(options.whitelist)
		? options.whitelist.filter((name) => typeof name === 'string' && name.trim().length > 0).map((name) => name.trim().toLowerCase())
		: []
	const dirs = (Array.isArray(options.methodologyDirs) ? options.methodologyDirs : [])
		.filter((dir) => typeof dir === 'string' && dir.length > 0)
		.filter((dir) => whitelist.length === 0 || whitelist.includes(path.basename(dir).toLowerCase()))
	const candidates = []
	const seen = new Set()
	for (const dir of dirs) {
		const allowBullets = BULLET_DIR_NAMES.includes(path.basename(dir).toLowerCase())
		const direct = []
		try {
			for (const entry of await readdir(dir, { withFileTypes: true })) {
				if (entry.isFile() && /\.md$/i.test(entry.name)) direct.push(path.join(dir, entry.name))
			}
		} catch {
			// A missing directory simply contributes nothing.
		}
		const deep = (await listMarkdownFiles(dir, { readdir })).filter((file) => /^methodology/i.test(path.basename(file)))
		for (const file of [...direct, ...deep]) {
			if (seen.has(file)) continue
			seen.add(file)
			const base = path.basename(file, path.extname(file))
			let text
			try {
				text = await readFile(file, 'utf8')
			} catch {
				continue
			}
			const items = extractMethodologySteps(text, { allowBullets })
			if (items.length === 0) continue
			candidates.push({
				name: base,
				kind: guessKind(base),
				sourceRef: `methodology:${file}`,
				items,
				evidence: `${file} · ${items.length} 条步骤`,
			})
		}
	}
	return candidates
}

/**
 * Candidates from keyword buckets of open tasks, one per (kind, keyword).
 *
 * @param {{tasks?: object[], projects?: object[], limit?: number}} options - inputs.
 * @returns {object[]} one candidate per non-empty bucket.
 */
export function clusterHistoryTemplates(options = {}) {
	const tasks = Array.isArray(options.tasks) ? options.tasks : []
	const projects = Array.isArray(options.projects) ? options.projects : []
	const perBucket = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : BUCKET_ITEM_LIMIT
	const kindById = new Map(projects.map((project) => [project.id, project.kind]))
	const buckets = new Map()
	for (const task of tasks) {
		if (task.status === 'done') continue
		const title = typeof task.title === 'string' ? task.title.trim() : ''
		if (title.length < 2) continue
		const kind = (task.projects ?? []).map((id) => kindById.get(id)).find((value) => typeof value === 'string')
		if (kind === undefined) continue
		const keyword = FLOW_KEYWORDS.find((word) => title.toLowerCase().includes(word.toLowerCase()))
		if (keyword === undefined) continue
		const bucketKey = `${kind}\u0000${keyword}`
		if (!buckets.has(bucketKey)) buckets.set(bucketKey, { kind, keyword, titles: new Map() })
		const bucket = buckets.get(bucketKey)
		const entry = bucket.titles.get(title)
		if (entry === undefined) bucket.titles.set(title, { title, priority: task.priority ?? 'P1', count: 1 })
		else entry.count += 1
	}
	const candidates = []
	for (const bucket of buckets.values()) {
		const items = [...bucket.titles.values()]
			.sort((a, b) => (b.count === a.count ? a.title.localeCompare(b.title) : b.count - a.count))
			.slice(0, perBucket)
			.map((entry) => ({ title: entry.title, defaultPriority: entry.priority, estimatedDays: null }))
		if (items.length === 0) continue
		candidates.push({
			name: `历史经验·${bucket.keyword}`,
			kind: bucket.kind,
			sourceRef: `history:${bucket.kind}:${bucket.keyword}`,
			items,
			evidence: `${items.length} 条来源`,
		})
	}
	return candidates
}

/**
 * Candidates from the `lesson` of finished tasks, grouped by project kind.
 *
 * @param {{tasks?: object[], projects?: object[]}} options - inputs.
 * @returns {object[]} one candidate per kind with lessons.
 */
export function lessonTemplates(options = {}) {
	const tasks = Array.isArray(options.tasks) ? options.tasks : []
	const projects = Array.isArray(options.projects) ? options.projects : []
	const kindById = new Map(projects.map((project) => [project.id, project.kind]))
	const groups = new Map()
	for (const task of tasks) {
		if (task.status !== 'done') continue
		const lesson = typeof task.lesson === 'string' ? task.lesson.trim() : ''
		if (lesson.length <= LESSON_MIN_LENGTH) continue
		const kind = (task.projects ?? []).map((id) => kindById.get(id)).find((value) => typeof value === 'string') ?? 'company-misc'
		const title = firstLine(lesson, 100)
		if (title.length === 0) continue
		if (!groups.has(kind)) groups.set(kind, new Map())
		const bucket = groups.get(kind)
		if (!bucket.has(title)) bucket.set(title, title)
	}
	const candidates = []
	for (const [kind, bucket] of groups) {
		const items = [...bucket.values()].map((title) => ({ title, defaultPriority: 'P1', estimatedDays: null }))
		candidates.push({
			name: `经验教训·${kind}`,
			kind,
			sourceRef: `lesson:${kind}`,
			items,
			evidence: `${items.length} 条来源`,
		})
	}
	return candidates
}

/**
 * Scan every source (read-only).
 *
 * @param {object} options - inputs and IO injection.
 * @param {string} [options.skillsDir] - skills root.
 * @param {string[]} [options.skillsWhitelist] - skill names to scan (empty = all).
 * @param {string[]} [options.methodologyDirs] - methodology roots.
 * @param {string[]} [options.methodologyWhitelist] - methodology dir basenames (empty = all).
 * @param {object[]} [options.tasks] - every task.
 * @param {object[]} [options.projects] - every project.
 * @param {Function} [options.readdir] - injected fs.readdir.
 * @param {Function} [options.readFile] - injected fs.readFile.
 * @returns {Promise<{candidates: object[], scannedSkills: string[], sourceBreakdown: {skill: number, methodology: number, history: number, lesson: number}}>} the candidates (never writes).
 */
export async function scanTemplateCandidates(options = {}) {
	const resolved = await resolveSkillDirs({ skillsDir: options.skillsDir, whitelist: options.skillsWhitelist, readdir: options.readdir })
	const [skills, methodology] = await Promise.all([
		skillCandidatesFrom(resolved.dirs, { readFile: options.readFile }),
		scanMethodologyTemplates({
			methodologyDirs: options.methodologyDirs,
			whitelist: options.methodologyWhitelist,
			readdir: options.readdir,
			readFile: options.readFile,
		}),
	])
	const history = clusterHistoryTemplates({ tasks: options.tasks, projects: options.projects })
	const lessons = lessonTemplates({ tasks: options.tasks, projects: options.projects })
	const seen = new Set()
	const candidates = []
	for (const candidate of [...skills, ...methodology, ...history, ...lessons]) {
		const key = `${candidate.sourceRef}\u0000${candidate.name}`
		if (seen.has(key)) continue
		seen.add(key)
		candidates.push(candidate)
	}
	return {
		candidates,
		scannedSkills: resolved.scanned,
		sourceBreakdown: {
			skill: skills.length,
			methodology: methodology.length,
			history: history.length,
			lesson: lessons.length,
		},
	}
}

/**
 * Merge candidates into the template list (pure).
 *
 * @param {object} options - inputs.
 * @param {object[]} options.templates - current templates (store shape).
 * @param {object[]} options.candidates - candidates to apply.
 * @param {'new'|'merge'} [options.merge] - append everything or merge by name.
 * @param {() => Date} [options.now] - clock for `updated_at`.
 * @returns {{templates: object[], applied: number}} the new list and how many were applied.
 */
export function applyTemplateCandidates(options = {}) {
	const templates = (Array.isArray(options.templates) ? options.templates : []).map((template) => structuredClone(template))
	const candidates = Array.isArray(options.candidates) ? options.candidates : []
	const merge = options.merge === 'merge'
	const stamp = (options.now ?? (() => new Date()))()
	const updatedAt = typeof stamp === 'string' ? stamp : toLocalIso(stamp)
	let applied = 0
	const nextId = () => {
		const max = templates.reduce((highest, template) => {
			const match = /^tpl(\d+)$/.exec(String(template.id ?? ''))
			return match === null ? highest : Math.max(highest, Number(match[1]))
		}, 0)
		return `tpl${max + 1}`
	}
	for (const candidate of candidates) {
		const name = typeof candidate?.name === 'string' ? candidate.name.trim() : ''
		const items = (Array.isArray(candidate?.items) ? candidate.items : [])
			.filter((item) => typeof item?.title === 'string' && item.title.trim().length > 0)
			.map((item) => ({
				title: item.title.trim(),
				default_priority: ['P0', 'P1', 'P2'].includes(item.defaultPriority ?? item.default_priority) ? (item.defaultPriority ?? item.default_priority) : 'P1',
				typical_days: Number.isFinite(Number(item.estimatedDays ?? item.typical_days))
					? Number(item.estimatedDays ?? item.typical_days)
					: null,
			}))
		if (name.length === 0 || items.length === 0) continue
		const kind = TEMPLATE_KINDS.includes(candidate.kind) ? candidate.kind : 'company-misc'
		const existing = merge ? templates.find((template) => template.name === name) : undefined
		if (existing !== undefined) {
			const seen = new Set(existing.items.map((item) => item.title))
			for (const item of items) {
				if (seen.has(item.title)) continue
				seen.add(item.title)
				existing.items.push(item)
			}
			existing.usage_count = (existing.usage_count ?? 0) + 1
			existing.updated_at = updatedAt
			applied += 1
			continue
		}
		templates.push({
			id: nextId(),
			name,
			kind,
			source: typeof candidate.sourceRef === 'string' && candidate.sourceRef.startsWith('skill:') ? 'skill' : 'scan',
			source_ref: typeof candidate.sourceRef === 'string' ? candidate.sourceRef : null,
			items,
			usage_count: 0,
			last_used_at: null,
			updated_at: updatedAt,
		})
		applied += 1
	}
	return { templates, applied }
}

/**
 * Validate a template list posted by the user.
 * @param {unknown} value - the `templates` array from the request body.
 * @returns {object[]} the cleaned templates (throws on invalid input).
 */
export function validateTemplateList(value) {
	if (!Array.isArray(value)) throw new Error('task-hub: templates 必须是数组')
	return value.map((template, index) => {
		if (template === null || typeof template !== 'object') throw new Error(`task-hub: 第 ${index + 1} 个模板不是对象`)
		const name = typeof template.name === 'string' ? template.name.trim() : ''
		if (name.length === 0) throw new Error(`task-hub: 第 ${index + 1} 个模板缺少 name`)
		if (!Array.isArray(template.items)) throw new Error(`task-hub: 模板「${name}」的 items 必须是数组`)
		return {
			id: typeof template.id === 'string' && template.id.length > 0 ? template.id : undefined,
			name,
			kind: TEMPLATE_KINDS.includes(template.kind) ? template.kind : 'company-misc',
			source: typeof template.source === 'string' ? template.source : 'user',
			source_ref: typeof template.sourceRef === 'string' ? template.sourceRef : (typeof template.source_ref === 'string' ? template.source_ref : null),
			items: template.items
				.filter((item) => item !== null && typeof item === 'object' && typeof item.title === 'string' && item.title.trim().length > 0)
				.map((item) => ({
					title: item.title.trim(),
					default_priority: ['P0', 'P1', 'P2'].includes(item.defaultPriority ?? item.default_priority)
						? (item.defaultPriority ?? item.default_priority)
						: 'P1',
					typical_days: Number.isFinite(Number(item.typicalDays ?? item.typical_days))
						? Number(item.typicalDays ?? item.typical_days)
						: null,
				})),
			usage_count: Number.isInteger(template.usageCount) && template.usageCount >= 0 ? template.usageCount : 0,
		}
	})
}

/**
 * Render a stored template for the API (camelCase).
 * @param {object} template - store shape.
 * @returns {object} API shape.
 */
export function publicTemplate(template) {
	return {
		id: template.id,
		name: template.name,
		kind: template.kind,
		source: template.source,
		sourceRef: template.source_ref ?? null,
		usageCount: template.usage_count ?? 0,
		items: (template.items ?? []).map((item) => ({
			title: item.title,
			defaultPriority: item.default_priority ?? 'P1',
			typicalDays: typeof item.typical_days === 'number' ? item.typical_days : null,
		})),
		updatedAt: template.updated_at ?? null,
	}
}
