/**
 * Local task search over the whole library (done included).
 *
 * The panel's instant fuzzy search is client-side; this module powers
 * `POST /search/ai`: a token-based, zero-model search. No LLM, no network —
 * the query is split into lowercase tokens and every task line
 * (id, status, priority, project, title, detail excerpt, tags, attachments,
 * due) is scored by how many tokens it contains.
 */

/** Detail excerpt length per task inside the search index. */
export const SEARCH_DETAIL_EXCERPT = 160

/** Hard cap of tasks scored in one search. */
export const SEARCH_INDEX_MAX = 400

/** Max search results kept. */
export const SEARCH_RESULTS_MAX = 12

/** One line of the task index handed to the scorer. */
function indexLine(task, projectNameOf) {
	const detail = String(task.detail ?? '').replace(/\s+/g, ' ').trim()
	const excerpt = detail.length > SEARCH_DETAIL_EXCERPT ? `${detail.slice(0, SEARCH_DETAIL_EXCERPT)}…` : detail
	const notes = Array.isArray(task.notes) ? task.notes.length : 0
	const atts = Array.isArray(task.attachments)
		? task.attachments.map((att) => (att === null || att === undefined ? '' : String(att.name ?? ''))).filter((name) => name !== '').join(',')
		: ''
	const tags = Array.isArray(task.tags) ? task.tags.join(',') : ''
	const parts = [
		`${task.id} [${task.status}] ${task.priority ?? 'P1'}`,
		projectNameOf(task),
		String(task.title ?? ''),
	]
	if (excerpt !== '') parts.push(excerpt)
	if (atts !== '') parts.push(`附件:${atts}`)
	if (tags !== '') parts.push(`标签:${tags}`)
	if (notes > 0) parts.push(`备注x${notes}`)
	if (typeof task.due === 'string' && task.due !== '') parts.push(`截止:${task.due.slice(0, 10)}`)
	return parts.join(' | ')
}

/**
 * Compact one-line-per-task search index.
 * @param {object[]} tasks - every task (done included).
 * @param {object[]} projects - every project.
 * @returns {string[]} index lines, one per task.
 */
export function buildSearchIndex(tasks, projects) {
	const names = new Map()
	for (const project of Array.isArray(projects) ? projects : []) {
		if (project === null || project === undefined) continue
		const last = String(project.name ?? '').split('/').filter((part) => part.trim().length > 0).pop()
		names.set(project.id, last ?? String(project.id))
	}
	const projectNameOf = (task) => (Array.isArray(task.projects) ? task.projects : [])
		.map((id) => names.get(id) ?? String(id))
		.join('/')
	return (Array.isArray(tasks) ? tasks : [])
		.filter((task) => task !== null && task !== undefined && typeof task.id === 'string')
		.slice(0, SEARCH_INDEX_MAX)
		.map((task) => indexLine(task, projectNameOf))
}

/**
 * Split a query into lowercase search tokens.
 * @param {unknown} query - raw query text.
 * @returns {string[]} non-empty tokens.
 */
export function tokenizeQuery(query) {
	return String(query ?? '')
		.toLowerCase()
		.split(/[\s,，、;；]+/)
		.filter((token) => token.length > 0)
}

/**
 * Score one lowercase haystack against the tokens.
 * @param {string} haystack - lowercase text to search.
 * @param {string[]} tokens - query tokens.
 * @returns {{hits: number, score: number}} hits and 0..1 relevance.
 */
export function scoreTokens(haystack, tokens) {
	if (tokens.length === 0) return { hits: 0, score: 0 }
	let hits = 0
	for (const token of tokens) {
		if (haystack.includes(token)) hits += 1
	}
	return { hits, score: hits / tokens.length }
}

/**
 * Run one search locally: tokens are matched against a per-task index line,
 * results are ranked by how many tokens hit (all-token hits first), ties keep
 * board order (id).
 *
 * @param {object} options - inputs.
 * @param {unknown} options.query - the user's question.
 * @param {object[]} [options.tasks] - every task.
 * @param {object[]} [options.projects] - every project.
 * @returns {Promise<{ok: true, results: {id: string, title: string, reason: string, score: number}[]}|{ok: false, error: string, message: string}>} the outcome.
 */
export async function runSearch(options = {}) {
	const query = typeof options.query === 'string' ? options.query.trim() : ''
	if (query.length === 0) return { ok: false, error: 'invalid-input', message: '查询为空' }
	const tasks = Array.isArray(options.tasks) ? options.tasks : []
	const projects = Array.isArray(options.projects) ? options.projects : []
	const tokens = tokenizeQuery(query)
	const names = new Map()
	for (const project of projects) {
		if (project === null || project === undefined) continue
		const last = String(project.name ?? '').split('/').filter((part) => part.trim().length > 0).pop()
		names.set(project.id, last ?? String(project.id))
	}
	const scored = []
	for (const task of tasks) {
		if (task === null || task === undefined || typeof task.id !== 'string') continue
		const line = indexLine(task, (entry) => (Array.isArray(entry.projects) ? entry.projects : [])
			.map((id) => names.get(id) ?? String(id))
			.join('/'))
		const { hits, score } = scoreTokens(line.toLowerCase(), tokens)
		if (hits > 0) scored.push({ task, hits, score })
	}
	scored.sort((a, b) => (b.score - a.score) || (b.hits - a.hits) || String(a.task.id).localeCompare(String(b.task.id)))
	const results = scored.slice(0, SEARCH_RESULTS_MAX).map(({ task, hits, score }) => ({
		id: task.id,
		title: String(task.title ?? ''),
		reason: `命中 ${hits}/${tokens.length} 个关键词`,
		score: Math.round(score * 100) / 100,
	}))
	return { ok: true, results }
}
