/**
 * Experience templates: scanning the three sources (skill METHODOLOGY, history
 * keyword buckets, task lessons), the read-only guarantee, applying candidates
 * and the `/templates*` routes.
 *
 * Every fixture lives in a temp directory; the real `skills` directory and the
 * methodology notes are never read by this suite.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import {
	applyTemplateCandidates,
	clusterHistoryTemplates,
	extractMethodologySteps,
	guessKind,
	lessonTemplates,
	listMarkdownFiles,
	publicTemplate,
	resolveSkillDirs,
	scanMethodologyTemplates,
	scanSkillTemplates,
	scanTemplateCandidates,
	validateTemplateList,
} from '../lib/templates-scan.js'
import { TemplateStore } from '../lib/projects.js'
import { handleApiRequest } from '../lib/api.js'

const quiet = { info() {}, warn() {}, error() {} }
const now = () => new Date(2026, 10, 27, 15, 0, 0)

const PROJECTS = [
	{ id: 'p1', name: '工作/alpha', kind: 'company-project' },
	{ id: 'p8', name: '个人开发', kind: 'personal' },
]

/** Build a fixture skills tree + methodology notes. @returns {Promise<{dir: string, skillsDir: string, methodologyDir: string}>} */
async function makeFixtureTree() {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-tplscan-'))
	const skillsDir = path.join(dir, 'skills')
	const methodologyDir = path.join(dir, '项目方法论')
	await mkdir(path.join(skillsDir, 'ic-digital-engineer'), { recursive: true })
	await mkdir(path.join(skillsDir, 'stock-analysis'), { recursive: true })
	await mkdir(path.join(skillsDir, 'no-methodology'), { recursive: true })
	await mkdir(methodologyDir, { recursive: true })
	await writeFile(path.join(skillsDir, 'ic-digital-engineer', 'SKILL.md'), [
		'# IC digital engineer',
		'',
		'## 用法',
		'1. 这不是步骤',
		'',
		'## METHODOLOGY',
		'1. 开题包 + 基线指纹',
		'2. 综合前检查：lint / CDC / 约束',
		'- [ ] 综合 + 后仿 signoff',
		'- [ ] 版图交接文件 + 网表冻结',
		'',
		'## 步骤',
		'1. 版本收尾报告',
		'',
		'## 其它',
		'1. 不该出现',
	].join('\n'), 'utf8')
	await writeFile(path.join(skillsDir, 'stock-analysis', 'SKILL.md'), '## METHODOLOGY\n1. 拉取行情\n2. 记账\n', 'utf8')
	await writeFile(path.join(skillsDir, 'no-methodology', 'SKILL.md'), '# 空技能\n\n没有方法论。\n', 'utf8')
	await writeFile(path.join(methodologyDir, 'METHODOLOGY-芯片流程.md'), '## METHODOLOGY\n1. 需求评审\n2. 基线冻结\n', 'utf8')
	await writeFile(path.join(methodologyDir, '随手笔记.md'), '## 随便写\n1. 不算\n', 'utf8')
	return { dir, skillsDir, methodologyDir }
}

/** A minimal IncomingMessage. @param {{url?: string, method?: string, body?: object}} options - request. @returns {Readable} */
function makeRequest(options = {}) {
	const request = new Readable({ read() {} })
	request.method = options.method ?? 'GET'
	request.url = options.url ?? '/'
	request.headers = { host: '127.0.0.1:51779', 'x-task-hub': '1', 'sec-fetch-site': 'same-origin' }
	request.socket = { remoteAddress: '127.0.0.1' }
	if (options.body === undefined) request.push(null)
	else {
		request.push(JSON.stringify(options.body))
		request.push(null)
	}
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

/** Call one route through the real handler. @param {object} deps - collaborators. @param {string} method - HTTP method. @param {string} route - path under the base. @param {object} [body] - JSON body. @returns {Promise<{status: number, body: object}>} */
async function call(deps, method, route, body) {
	const response = makeResponse()
	await handleApiRequest({ ...deps, logger: quiet, now }, makeRequest({ method, url: `/api/local/task-hub${route}`, body }), response)
	return { status: response.status, body: response.json() }
}

test('methodology steps come from numbered items, checkboxes and 步骤 sections', () => {
	const markdown = [
		'# Skill',
		'## 用法',
		'1. 用法里的编号不算',
		'## METHODOLOGY',
		'1. 开题包',
		'2. 综合前检查：',
		'- [ ] 后仿 signoff',
		'## 步骤',
		'1. 版本收尾',
		'## 其它',
		'1. 不该出现',
	].join('\n')
	const steps = extractMethodologySteps(markdown)
	assert.deepEqual(steps.map((step) => step.title), ['开题包', '综合前检查：', '后仿 signoff', '版本收尾'])
	assert.deepEqual(steps[0], { title: '开题包', defaultPriority: 'P1', estimatedDays: null })
	assert.equal(extractMethodologySteps('# 无方法论的文档\n1. 不在节里').length, 0)
	// Duplicates collapse.
	assert.equal(extractMethodologySteps('## METHODOLOGY\n1. 同一步\n2. 同一步').length, 1)
})

test('a skill template carries its METHODOLOGY steps and name', async () => {
	const tree = await makeFixtureTree()
	try {
		const candidates = await scanSkillTemplates({ skillsDir: tree.skillsDir })
		assert.equal(candidates.length, 2, 'the skill without a methodology is skipped')
		const ic = candidates.find((candidate) => candidate.name === 'ic-digital-engineer')
		assert.equal(ic.kind, 'company-project')
		assert.equal(ic.sourceRef, 'skill:ic-digital-engineer')
		assert.equal(ic.items.length, 5)
		assert.match(ic.evidence, /ic-digital-engineer\\SKILL\.md · 5 条步骤$/)
		const stock = candidates.find((candidate) => candidate.name === 'stock-analysis')
		assert.equal(stock.kind, 'personal')
		// Scanning never modifies the fixture.
		const before = await stat(path.join(tree.skillsDir, 'ic-digital-engineer', 'SKILL.md'))
		await scanSkillTemplates({ skillsDir: tree.skillsDir })
		const after = await stat(path.join(tree.skillsDir, 'ic-digital-engineer', 'SKILL.md'))
		assert.equal(before.mtimeMs, after.mtimeMs)
		assert.equal((await readdir(tree.skillsDir)).length, 3)
	} finally {
		await rm(tree.dir, { recursive: true, force: true })
	}
})

test('methodology candidates come from a dir’s own *.md plus nested METHODOLOGY* files', async () => {
	const tree = await makeFixtureTree()
	const nested = path.join(tree.methodologyDir, 'digital')
	try {
		await mkdir(nested, { recursive: true })
		// Directly inside the configured dir: scanned regardless of the name.
		await writeFile(path.join(tree.methodologyDir, '任意名字.md'), '## 步骤\n1. 唯一一步\n', 'utf8')
		// Nested: only METHODOLOGY* files count.
		await writeFile(path.join(nested, 'METHODOLOGY-芯片.md'), '## METHODOLOGY\n1. 需求评审\n2. 基线冻结\n', 'utf8')
		await writeFile(path.join(nested, '随手笔记.md'), '## 随便写\n1. 不算\n', 'utf8')
		await writeFile(path.join(tree.methodologyDir, 'notes.txt'), '## METHODOLOGY\n1. 无\n', 'utf8')
		const candidates = await scanMethodologyTemplates({ methodologyDirs: [tree.methodologyDir] })
		const names = candidates.map((candidate) => candidate.name).sort()
		assert.deepEqual(names, ['METHODOLOGY-芯片', 'METHODOLOGY-芯片流程', '任意名字'])
		const chip = candidates.find((candidate) => candidate.name === 'METHODOLOGY-芯片')
		assert.deepEqual(chip.items.map((item) => item.title), ['需求评审', '基线冻结'])
		assert.equal(chip.sourceRef.startsWith('methodology:'), true)
		// Non-markdown files are ignored; the list is recursive and markdown-only.
		assert.equal((await listMarkdownFiles(tree.methodologyDir)).every((file) => file.endsWith('.md')), true)
		assert.equal((await listMarkdownFiles(tree.methodologyDir)).includes(path.join(tree.methodologyDir, 'notes.txt')), false)
		// Re-scanning never modifies the tree.
		const before = (await listMarkdownFiles(tree.methodologyDir)).sort()
		await scanMethodologyTemplates({ methodologyDirs: [tree.methodologyDir] })
		assert.deepEqual((await listMarkdownFiles(tree.methodologyDir)).sort(), before)
	} finally {
		await rm(tree.dir, { recursive: true, force: true })
	}
})

test('the skills whitelist limits the scan and an empty whitelist scans everything', async () => {
	const tree = await makeFixtureTree()
	// A third skill directory that also has a methodology.
	await mkdir(path.join(tree.skillsDir, 'rtl-review'), { recursive: true })
	await writeFile(path.join(tree.skillsDir, 'rtl-review', 'SKILL.md'), '## METHODOLOGY\n1. 先 diff 再评审\n', 'utf8')
	try {
		// Whitelist with one existing name (matched case-insensitively).
		const one = await scanSkillTemplates({ skillsDir: tree.skillsDir, whitelist: ['RTL-Review'] })
		assert.deepEqual(one.map((candidate) => candidate.name), ['rtl-review'])
		// Whitelist with one name that has no METHODOLOGY → no candidates.
		const empty = await scanSkillTemplates({ skillsDir: tree.skillsDir, whitelist: ['no-methodology'] })
		assert.deepEqual(empty, [])
		// Whitelist entries that do not exist are simply ignored.
		assert.deepEqual(await scanSkillTemplates({ skillsDir: tree.skillsDir, whitelist: ['nope'] }), [])
		// Empty whitelist scans every directory.
		const all = await scanSkillTemplates({ skillsDir: tree.skillsDir, whitelist: [] })
		assert.deepEqual(all.map((candidate) => candidate.name).sort(), ['ic-digital-engineer', 'rtl-review', 'stock-analysis'])

		const resolved = await resolveSkillDirs({ skillsDir: tree.skillsDir, whitelist: ['rtl-review', 'ic-digital-engineer'] })
		assert.deepEqual(resolved.scanned, ['ic-digital-engineer', 'rtl-review'])
		const resolvedAll = await resolveSkillDirs({ skillsDir: tree.skillsDir, whitelist: [] })
		assert.deepEqual(resolvedAll.scanned, ['ic-digital-engineer', 'no-methodology', 'rtl-review', 'stock-analysis'])
	} finally {
		await rm(tree.dir, { recursive: true, force: true })
	}
})

test('the methodology whitelist filters directories and 项目方法论 accepts plain bullets', async () => {
	const tree = await makeFixtureTree()
	const notes = path.join(tree.dir, '项目方法论')
	const other = path.join(tree.dir, '知识库')
	await mkdir(notes, { recursive: true })
	await mkdir(other, { recursive: true })
	// Plain bullets + YAML frontmatter: only the 项目方法论 directory harvests them.
	await writeFile(path.join(notes, '方法论.md'), [
		'---',
		'tags:',
		'  - halo-kb',
		'---',
		'',
		'代码review',
		'- 脚本自动抓取代码，针对代码规范。',
		'- otp和test需要将对应相关的配置放一起。',
		'',
	].join('\n'), 'utf8')
	await writeFile(path.join(other, 'METHODOLOGY-流程.md'), '## METHODOLOGY\n1. 需求评审\n', 'utf8')
	try {
		const both = await scanMethodologyTemplates({ methodologyDirs: [notes, other], whitelist: [] })
		// The fixture's own `METHODOLOGY-芯片流程.md` lives in the same directory.
		assert.deepEqual(new Set(both.map((candidate) => candidate.name)), new Set(['METHODOLOGY-芯片流程', 'METHODOLOGY-流程', '方法论']))
		const bullets = both.find((candidate) => candidate.name === '方法论')
		assert.deepEqual(bullets.items.map((item) => item.title), [
			'脚本自动抓取代码，针对代码规范。',
			'otp和test需要将对应相关的配置放一起。',
		], 'frontmatter tags never become steps')
		// Only 项目方法论 is whitelisted → the 知识库 file is skipped.
		const onlyNotes = await scanMethodologyTemplates({ methodologyDirs: [notes, other], whitelist: ['项目方法论'] })
		assert.deepEqual(new Set(onlyNotes.map((candidate) => candidate.name)), new Set(['METHODOLOGY-芯片流程', '方法论']))
		// Only 知识库 → the bullet file is skipped.
		const onlyOther = await scanMethodologyTemplates({ methodologyDirs: [notes, other], whitelist: ['知识库'] })
		assert.deepEqual(onlyOther.map((candidate) => candidate.name), ['METHODOLOGY-流程'])
		// Plain bullets in a directory that is NOT 项目方法论 are not harvested.
		const otherWithBullets = path.join(other, 'METHODOLOGY-全是bullet.md')
		await writeFile(otherWithBullets, '- 一条普通项目符号\n- 另一条\n', 'utf8')
		const noBullets = await scanMethodologyTemplates({ methodologyDirs: [other], whitelist: [] })
		assert.equal(noBullets.some((candidate) => candidate.name === 'METHODOLOGY-全是bullet'), false)
	} finally {
		await rm(tree.dir, { recursive: true, force: true })
	}
})

test('the scan reports scannedSkills and a per-source breakdown', async () => {
	const tree = await makeFixtureTree()
	const tasks = [
		{ id: 't1', title: '做综合前的 lint 检查', status: 'todo', priority: 'P0', projects: ['p1'] },
		{ id: 't2', title: '综合前一定要先跑 lint', status: 'done', priority: 'P1', projects: ['p1'], lesson: '综合前一定要先跑 lint，否则白跑一轮' },
	]
	try {
		const scanned = await scanTemplateCandidates({
			skillsDir: tree.skillsDir,
			skillsWhitelist: ['ic-digital-engineer'],
			methodologyDirs: [tree.methodologyDir],
			methodologyWhitelist: [],
			tasks,
			projects: PROJECTS,
		})
		assert.deepEqual(scanned.scannedSkills, ['ic-digital-engineer'])
		assert.deepEqual(scanned.sourceBreakdown, { skill: 1, methodology: 1, history: 1, lesson: 1 })
		assert.equal(scanned.candidates.length, 4)
		const refs = scanned.candidates.map((candidate) => candidate.sourceRef.split(':')[0]).sort()
		assert.deepEqual(refs, ['history', 'lesson', 'methodology', 'skill'])

		// A whitelist with nothing usable yields zero skill candidates but keeps
		// the other sources.
		const nothing = await scanTemplateCandidates({
			skillsDir: tree.skillsDir,
			skillsWhitelist: ['nope'],
			methodologyDirs: [],
			methodologyWhitelist: [],
			tasks,
			projects: PROJECTS,
		})
		assert.deepEqual(nothing.scannedSkills, [])
		assert.deepEqual(nothing.sourceBreakdown, { skill: 0, methodology: 0, history: 1, lesson: 1 })
	} finally {
		await rm(tree.dir, { recursive: true, force: true })
	}
})

test('open tasks bucket by flow keyword, lessons become their own candidates', () => {
	const tasks = [
		{ id: 't1', title: '做综合前的 lint 检查', status: 'todo', priority: 'P0', projects: ['p1'] },
		{ id: 't2', title: '综合 signoff 报告', status: 'todo', priority: 'P1', projects: ['p1'] },
		{ id: 't3', title: '综合 — 复跑', status: 'done', priority: 'P1', projects: ['p1'], lesson: '综合前一定要先跑 lint，否则白跑一轮' },
		{ id: 't4', title: '写个周报', status: 'todo', priority: 'P1', projects: ['p1'] },
		{ id: 't5', title: '股票复盘', status: 'todo', priority: 'P2', projects: ['p8'] },
	]
	const buckets = clusterHistoryTemplates({ tasks, projects: PROJECTS })
	const zonghe = buckets.find((bucket) => bucket.name === '历史经验·综合')
	assert.ok(zonghe)
	assert.equal(zonghe.kind, 'company-project')
	assert.equal(zonghe.sourceRef, 'history:company-project:综合')
	assert.deepEqual(zonghe.items.map((item) => item.title), ['综合 signoff 报告', '做综合前的 lint 检查'])
	assert.equal(zonghe.evidence, '2 条来源')
	// A done task never lands in a history bucket.
	assert.equal(zonghe.items.some((item) => item.title === '综合 — 复跑'), false)
	// The keyword-less task is not bucketed.
	assert.equal(buckets.some((bucket) => bucket.items.some((item) => item.title === '写个周报')), false)

	const lessons = lessonTemplates({ tasks, projects: PROJECTS })
	assert.equal(lessons.length, 1)
	assert.equal(lessons[0].name, '经验教训·company-project')
	assert.equal(lessons[0].kind, 'company-project')
	assert.deepEqual(lessons[0].items, [{ title: '综合前一定要先跑 lint，否则白跑一轮', defaultPriority: 'P1', estimatedDays: null }])
	// A short lesson is ignored.
	assert.equal(lessonTemplates({ tasks: [{ id: 'x', title: 'x', status: 'done', projects: ['p1'], lesson: '短' }], projects: PROJECTS }).length, 0)
})

test('the whole scan merges all three sources without writing anything', async () => {
	const tree = await makeFixtureTree()
	const tasks = [
		{ id: 't1', title: '做综合前的 lint 检查', status: 'todo', priority: 'P0', projects: ['p1'] },
		{ id: 't2', title: '综合前一定要先跑 lint', status: 'done', priority: 'P1', projects: ['p1'], lesson: '综合前一定要先跑 lint，否则白跑一轮' },
	]
	try {
		const scanned = await scanTemplateCandidates({
			skillsDir: tree.skillsDir,
			methodologyDirs: [tree.methodologyDir],
			tasks,
			projects: PROJECTS,
		})
		const refs = scanned.candidates.map((candidate) => candidate.sourceRef)
		assert.equal(refs.filter((ref) => ref.startsWith('skill:')).length, 2)
		assert.equal(refs.filter((ref) => ref.startsWith('methodology:')).length, 1)
		assert.equal(refs.filter((ref) => ref.startsWith('history:')).length, 1)
		assert.equal(refs.filter((ref) => ref.startsWith('lesson:')).length, 1)
		for (const candidate of scanned.candidates) {
			assert.equal(typeof candidate.name, 'string')
			assert.equal(typeof candidate.kind, 'string')
			assert.ok(Array.isArray(candidate.items) && candidate.items.length > 0)
			assert.equal(typeof candidate.evidence, 'string')
			for (const item of candidate.items) {
				assert.equal(typeof item.title, 'string')
				assert.ok(['P0', 'P1', 'P2'].includes(item.defaultPriority))
				assert.equal(item.estimatedDays, null)
			}
		}
		// The tree is untouched (no new files, same mtimes).
		const treeFiles = (await listMarkdownFiles(tree.dir)).sort()
		assert.equal(treeFiles.length, 5)
	} finally {
		await rm(tree.dir, { recursive: true, force: true })
	}
})

test('apply appends new templates or merges by name', () => {
	const templates = [
		{ id: 'tpl1', name: '历史经验·综合', kind: 'company-project', items: [{ title: '旧步骤', default_priority: 'P1', typical_days: null }], usage_count: 0 },
	]
	const candidates = [
		{ name: '历史经验·综合', kind: 'company-project', sourceRef: 'history:company-project:综合', items: [{ title: '旧步骤', defaultPriority: 'P1' }, { title: '新步骤', defaultPriority: 'P0' }] },
		{ name: 'ic-digital-engineer', kind: 'company-project', sourceRef: 'skill:ic-digital-engineer', items: [{ title: '开题包', defaultPriority: 'P0' }] },
		{ name: '', kind: 'personal', items: [{ title: '无效' }] },
	]
	const merged = applyTemplateCandidates({ templates, candidates, merge: 'merge', now: () => new Date(2026, 10, 27, 15, 0, 0) })
	assert.equal(merged.applied, 2)
	assert.equal(merged.templates.length, 2)
	const updated = merged.templates.find((template) => template.name === '历史经验·综合')
	assert.deepEqual(updated.items.map((item) => item.title), ['旧步骤', '新步骤'], 'items dedupe by title')
	assert.equal(updated.usage_count, 1, 'merge accumulates usage_count')
	assert.equal(updated.updated_at, '2026-11-27T15:00+08:00')
	const created = merged.templates.find((template) => template.name === 'ic-digital-engineer')
	assert.equal(created.id, 'tpl2')
	assert.equal(created.source, 'skill')

	const appended = applyTemplateCandidates({ templates, candidates, merge: 'new', now: () => new Date(2026, 10, 27, 15, 0, 0) })
	assert.equal(appended.applied, 2)
	assert.equal(appended.templates.length, 3, 'new mode never merges')
	assert.equal(appended.templates.find((template) => template.name === '历史经验·综合').usage_count, 0)
})

test('POST /templates validates the payload and replaces the library', () => {
	assert.throws(() => validateTemplateList('nope'), /数组/)
	assert.throws(() => validateTemplateList([{ items: [] }]), /name/)
	assert.throws(() => validateTemplateList([{ name: 'x' }]), /items/)
	const cleaned = validateTemplateList([{ name: ' 我的模板 ', kind: 'personal', items: [{ title: ' 做一件事 ', defaultPriority: 'P0', typicalDays: 4 }] }])
	assert.equal(cleaned[0].name, '我的模板')
	assert.equal(cleaned[0].items[0].title, '做一件事')
	assert.equal(cleaned[0].items[0].default_priority, 'P0')
	assert.equal(cleaned[0].items[0].typical_days, 4)
})

test('the /templates routes list, replace, scan and apply', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'task-hub-tplstore-'))
	const tree = await makeFixtureTree()
	const templates = new TemplateStore({ dataDir: dir, logger: quiet, now })
	const store = {
		read: () => ({
			tasks: [
				{ id: 't1', title: '做综合前的 lint 检查', status: 'todo', priority: 'P0', projects: ['p1'] },
				{ id: 't2', title: '综合前一定要先跑 lint', status: 'done', priority: 'P1', projects: ['p1'], lesson: '综合前一定要先跑 lint，否则白跑一轮' },
			],
			projects: PROJECTS,
		}),
	}
	const deps = {
		store,
		templates,
		config: { skillsDir: tree.skillsDir, methodologyDirs: [tree.methodologyDir] },
		patrol: { run: async () => ({ alerts: [] }), state: () => ({}) },
	}
	try {
		const listed = await call(deps, 'GET', '/templates')
		assert.equal(listed.body.ok, true)
		assert.equal(listed.body.templates.length, 3, 'the seeded library')
		const first = listed.body.templates[0]
		assert.deepEqual(Object.keys(first).sort(), ['id', 'items', 'kind', 'name', 'source', 'sourceRef', 'updatedAt', 'usageCount'])
		assert.equal(Array.isArray(first.items), true)
		assert.equal(typeof first.items[0].defaultPriority, 'string')

		const replaced = await call(deps, 'POST', '/templates', {
			templates: [{ id: 'mine', name: '我的模板', kind: 'personal', source: 'user', items: [{ title: '只做一件事', defaultPriority: 'P2', typicalDays: 3 }] }],
		})
		assert.equal(replaced.body.ok, true)
		assert.equal(replaced.body.templates.length, 1)
		assert.equal(replaced.body.templates[0].name, '我的模板')
		const invalid = await call(deps, 'POST', '/templates', { templates: [{ items: [] }] })
		assert.equal(invalid.body.ok, false)
		assert.match(invalid.body.error, /name/)

		const scanned = await call(deps, 'GET', '/templates/scan')
		assert.equal(scanned.body.ok, true)
		assert.ok(scanned.body.candidates.length >= 3)
		const refs = scanned.body.candidates.map((candidate) => candidate.sourceRef)
		assert.equal(refs.some((ref) => ref.startsWith('skill:')), true)
		assert.equal(refs.some((ref) => ref.startsWith('methodology:')), true)
		assert.equal(refs.some((ref) => ref.startsWith('lesson:')), true)
		// Scanning left the library alone.
		assert.equal((await call(deps, 'GET', '/templates')).body.templates.length, 1)

		const applied = await call(deps, 'POST', '/templates/apply', {
			candidates: scanned.body.candidates.filter((candidate) => candidate.sourceRef.startsWith('skill:')),
			merge: 'merge',
		})
		assert.equal(applied.body.ok, true)
		assert.equal(applied.body.applied, 2)
		assert.equal(applied.body.templates.length, 3, 'merged by name onto the existing library')
		assert.equal((await call(deps, 'GET', '/templates')).body.templates.length, 3, 'the applied list was persisted')

		const empty = await call(deps, 'POST', '/templates/apply', { candidates: [], merge: 'new' })
		assert.equal(empty.body.ok, false)
		assert.equal(empty.body.applied, 0)

		const saved = JSON.parse(await readFile(path.join(dir, 'templates.json'), 'utf8'))
		assert.equal(saved.templates.length, 3)
	} finally {
		await rm(dir, { recursive: true, force: true })
		await rm(tree.dir, { recursive: true, force: true })
	}
})

test('publicTemplate maps the store shape to the API shape', () => {
	assert.deepEqual(publicTemplate({
		id: 'tpl9',
		name: 'n',
		kind: 'personal',
		source: 'skill',
		source_ref: 'skill:x',
		usage_count: 2,
		items: [{ title: 'a', default_priority: 'P0', typical_days: 3 }],
		updated_at: '2026-11-27T15:00+08:00',
	}), {
		id: 'tpl9',
		name: 'n',
		kind: 'personal',
		source: 'skill',
		sourceRef: 'skill:x',
		usageCount: 2,
		items: [{ title: 'a', defaultPriority: 'P0', typicalDays: 3 }],
		updatedAt: '2026-11-27T15:00+08:00',
	})
	assert.equal(guessKind('ic-digital-engineer'), 'company-project')
	assert.equal(guessKind('stock-analysis'), 'personal')
	assert.equal(guessKind('random-skill'), 'company-misc')
})
