/**
 * GitHub repository tools for DeepSeek Harness.
 *
 * Registers three model-facing tools on `ctx.tools`:
 *   - `github_search_repos`  search repositories by GitHub search syntax
 *   - `github_get_repo`      read one repository's metadata
 *   - `github_get_readme`    read one repository's README (truncated)
 *
 * The plugin is read-only and uses the public REST API. A token is optional and
 * only raises the rate limit; it is read from the row config (`config.token`),
 * then `GITHUB_TOKEN`, then `GH_TOKEN`.
 *
 * @module dsh-plugin-github-repos
 */

const API_ROOT = 'https://api.github.com'
const USER_AGENT = 'dsh-plugin-github-repos'
const DEFAULT_TIMEOUT_MS = 15_000
const MAX_SEARCH_LIMIT = 10
const MAX_README_CHARS = 12_000

export const name = 'github-repos'
export const inject = ['tools']

/**
 * Resolve the optional GitHub token: row config first, then the conventional
 * environment variables.
 * @param {Record<string, unknown> | undefined} config - the bundle row config.
 * @returns {string} a token, or an empty string when unauthenticated.
 */
function resolveToken(config) {
  const configured = config !== null && typeof config === 'object' ? config.token : undefined
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  const env = typeof process === 'object' && process !== null ? process.env : undefined
  const token = env?.GITHUB_TOKEN ?? env?.GH_TOKEN ?? ''
  return typeof token === 'string' ? token.trim() : ''
}

/**
 * Call the GitHub REST API and return the decoded JSON body.
 * @param {string} path - path beginning with `/`, including any query string.
 * @param {{ token: string, signal: AbortSignal, timeoutMs?: number }} options - credentials and cancellation.
 * @returns {Promise<any>} the JSON response body.
 */
async function githubRequest(path, { token, signal, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': USER_AGENT,
    'X-GitHub-Api-Version': '2022-11-28',
  }
  if (token !== '') headers.Authorization = `Bearer ${token}`

  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new Error(`GitHub request timed out after ${timeoutMs} ms`))
  }, timeoutMs)
  const forwardAbort = () => controller.abort(signal.reason ?? new Error('GitHub request cancelled'))
  if (signal.aborted) forwardAbort()
  else signal.addEventListener('abort', forwardAbort, { once: true })

  let response
  try {
    response = await fetch(`${API_ROOT}${path}`, { headers, signal: controller.signal })
  } catch (cause) {
    if (controller.signal.aborted) {
      const reason = controller.signal.reason
      throw new Error(reason instanceof Error ? reason.message : 'GitHub request was cancelled')
    }
    throw new Error(`GitHub request failed: ${cause instanceof Error ? cause.message : String(cause)}`)
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', forwardAbort)
  }

  if (!response.ok) {
    let detail = ''
    try {
      const body = await response.json()
      if (body !== null && typeof body === 'object' && typeof body.message === 'string') detail = `: ${body.message}`
    } catch {
      // A non-JSON error body carries no extra detail.
    }
    let hint = ''
    const remaining = response.headers.get('x-ratelimit-remaining')
    const reset = response.headers.get('x-ratelimit-reset')
    if ((response.status === 403 || response.status === 429) && remaining === '0') {
      const resetAt = reset === null ? undefined : new Date(Number(reset) * 1000).toISOString()
      hint = ` (rate limit exhausted${resetAt === undefined ? '' : `; resets at ${resetAt}`}; set GITHUB_TOKEN or the row's config.token for 5000 requests/hour)`
    }
    throw new Error(`GitHub API responded ${response.status} ${response.statusText}${detail}${hint}`)
  }

  return await response.json()
}

/**
 * Read one required non-empty string argument.
 * @param {unknown} value - candidate argument value.
 * @param {string} field - parameter name used in the error message.
 * @returns {string} the trimmed value.
 */
function requiredString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`"${field}" must be a non-empty string`)
  }
  return value.trim()
}

/**
 * Read an optional `owner`/`repo` pair into the API path segment.
 * @param {Record<string, unknown>} args - tool arguments.
 * @returns {string} the `owner/repo` path segment, URL-encoded per part.
 */
function repoPath(args) {
  const owner = requiredString(args?.owner, 'owner')
  const repo = requiredString(args?.repo, 'repo')
  return `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
}

/**
 * Normalize one repository payload into the compact, stable result shape.
 * @param {any} repo - a repository object from the GitHub API.
 * @returns {Record<string, unknown>} the model-facing repository summary.
 */
function summarizeRepo(repo) {
  const source = repo !== null && typeof repo === 'object' ? repo : {}
  return {
    fullName: typeof source.full_name === 'string' ? source.full_name : '',
    htmlUrl: typeof source.html_url === 'string' ? source.html_url : '',
    description: typeof source.description === 'string' ? source.description : '',
    stars: typeof source.stargazers_count === 'number' ? source.stargazers_count : 0,
    forks: typeof source.forks_count === 'number' ? source.forks_count : 0,
    language: typeof source.language === 'string' ? source.language : '',
    topics: Array.isArray(source.topics) ? source.topics.filter(topic => typeof topic === 'string') : [],
    updatedAt: typeof source.updated_at === 'string' ? source.updated_at : '',
    archived: source.archived === true,
  }
}

/**
 * Render one repository summary as a model-facing line block.
 * @param {Record<string, unknown>} repo - normalized repository summary.
 * @returns {string} the rendered block.
 */
function formatRepo(repo) {
  const lines = [`${repo.fullName} — ${repo.stars}★, ${repo.forks} forks`]
  if (repo.description !== '') lines.push(repo.description)
  if (repo.language !== '') lines.push(`Language: ${repo.language}`)
  if (repo.archived) lines.push('Archived: yes')
  if (repo.topics.length > 0) lines.push(`Topics: ${repo.topics.join(', ')}`)
  if (repo.updatedAt !== '') lines.push(`Updated: ${repo.updatedAt}`)
  lines.push(repo.htmlUrl)
  return lines.join('\n')
}

export function apply(ctx, config) {
  const token = resolveToken(config)

  ctx.tools.register({
    name: 'github_search_repos',
    description: 'Search GitHub repositories. Use GitHub search syntax in `query`, for example "topic:dsh language:TypeScript", "language:rust stars:>1000", or "user:yebing137-cmd". Returns the repository name, description, stars, language, topics, and URL.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          description: 'GitHub repository search query. Supports qualifiers such as language:, stars:, topic:, and user:.',
        },
        limit: {
          type: 'integer',
          description: 'How many repositories to return, from 1 to 10. Defaults to 5.',
        },
      },
      required: ['query'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['totalCount', 'items'],
        properties: {
          totalCount: { type: 'integer' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['fullName', 'htmlUrl', 'description', 'stars', 'forks', 'language', 'topics', 'updatedAt', 'archived'],
              properties: {
                fullName: { type: 'string' },
                htmlUrl: { type: 'string' },
                description: { type: 'string' },
                stars: { type: 'integer' },
                forks: { type: 'integer' },
                language: { type: 'string' },
                topics: { type: 'array', items: { type: 'string' } },
                updatedAt: { type: 'string' },
                archived: { type: 'boolean' },
              },
            },
          },
        },
      },
      render(args, value) {
        if (value.items.length === 0) {
          return [{ type: 'text', text: `No GitHub repositories matched "${args.query}".` }]
        }
        const blocks = value.items.map((item, index) => `${index + 1}. ${formatRepo(item)}`)
        return [{
          type: 'text',
          text: `Repositories for "${args.query}" (${value.totalCount} total, showing ${value.items.length}):\n\n${blocks.join('\n\n')}`,
        }]
      },
    },
    presentCall(args) {
      return { card: 'generic', title: `Search GitHub repositories: ${args.query}`, kind: 'search', rawInput: args }
    },
    async execute(args, exec) {
      const query = requiredString(args?.query, 'query')
      const rawLimit = args?.limit
      let limit = 5
      if (rawLimit !== undefined && rawLimit !== null) {
        if (typeof rawLimit !== 'number' || !Number.isInteger(rawLimit)) throw new Error('"limit" must be an integer')
        limit = Math.min(Math.max(rawLimit, 1), MAX_SEARCH_LIMIT)
      }
      const search = new URLSearchParams({ q: query, per_page: String(limit) })
      const body = await githubRequest(`/search/repositories?${search.toString()}`, { token, signal: exec.signal })
      const items = Array.isArray(body?.items) ? body.items.slice(0, limit).map(summarizeRepo) : []
      return {
        totalCount: typeof body?.total_count === 'number' ? body.total_count : items.length,
        items,
      }
    },
  })

  ctx.tools.register({
    name: 'github_get_repo',
    description: 'Read one GitHub repository: description, stars, forks, open issues, language, license, topics, default branch, homepage, and activity timestamps. Use `owner` and `repo` (for example owner "deepseek-ai", repo "deepseek-harness").',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        owner: { type: 'string', description: 'Repository owner: a user or organization login.' },
        repo: { type: 'string', description: 'Repository name, without the owner prefix.' },
      },
      required: ['owner', 'repo'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: [
          'fullName', 'htmlUrl', 'description', 'stars', 'forks', 'openIssues', 'watchers',
          'language', 'license', 'topics', 'defaultBranch', 'homepage', 'archived',
          'createdAt', 'updatedAt', 'pushedAt', 'ownerLogin',
        ],
        properties: {
          fullName: { type: 'string' },
          htmlUrl: { type: 'string' },
          description: { type: 'string' },
          stars: { type: 'integer' },
          forks: { type: 'integer' },
          openIssues: { type: 'integer' },
          watchers: { type: 'integer' },
          language: { type: 'string' },
          license: { type: 'string' },
          topics: { type: 'array', items: { type: 'string' } },
          defaultBranch: { type: 'string' },
          homepage: { type: 'string' },
          archived: { type: 'boolean' },
          createdAt: { type: 'string' },
          updatedAt: { type: 'string' },
          pushedAt: { type: 'string' },
          ownerLogin: { type: 'string' },
        },
      },
      render(_args, value) {
        const lines = [
          `${value.fullName} — ${value.stars}★, ${value.forks} forks, ${value.openIssues} open issues`,
        ]
        if (value.description !== '') lines.push(value.description)
        if (value.ownerLogin !== '') lines.push(`Owner: ${value.ownerLogin}`)
        if (value.language !== '') lines.push(`Language: ${value.language}`)
        if (value.license !== '') lines.push(`License: ${value.license}`)
        if (value.topics.length > 0) lines.push(`Topics: ${value.topics.join(', ')}`)
        lines.push(`Default branch: ${value.defaultBranch === '' ? 'unknown' : value.defaultBranch}`)
        if (value.homepage !== '') lines.push(`Homepage: ${value.homepage}`)
        lines.push(`Created: ${value.createdAt === '' ? 'unknown' : value.createdAt}`)
        lines.push(`Updated: ${value.updatedAt === '' ? 'unknown' : value.updatedAt}`)
        lines.push(`Last push: ${value.pushedAt === '' ? 'unknown' : value.pushedAt}`)
        if (value.archived) lines.push('Archived: yes')
        lines.push(value.htmlUrl)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    presentCall(args) {
      return { card: 'generic', title: `Read GitHub repository: ${args.owner}/${args.repo}`, kind: 'fetch', rawInput: args }
    },
    async execute(args, exec) {
      const body = await githubRequest(`/repos/${repoPath(args)}`, { token, signal: exec.signal })
      const summary = summarizeRepo(body)
      const license = body?.license
      return {
        ...summary,
        openIssues: typeof body?.open_issues_count === 'number' ? body.open_issues_count : 0,
        watchers: typeof body?.watchers_count === 'number' ? body.watchers_count : 0,
        license: license !== null && typeof license === 'object' && typeof license.spdx_id === 'string' ? license.spdx_id : '',
        defaultBranch: typeof body?.default_branch === 'string' ? body.default_branch : '',
        homepage: typeof body?.homepage === 'string' ? body.homepage : '',
        createdAt: typeof body?.created_at === 'string' ? body.created_at : '',
        pushedAt: typeof body?.pushed_at === 'string' ? body.pushed_at : '',
        ownerLogin: typeof body?.owner?.login === 'string' ? body.owner.login : '',
      }
    },
  })

  ctx.tools.register({
    name: 'github_get_readme',
    description: 'Read the README of one GitHub repository as text. Long READMEs are truncated. Use `owner` and `repo`; `ref` optionally reads the README at a branch, tag, or commit.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        owner: { type: 'string', description: 'Repository owner: a user or organization login.' },
        repo: { type: 'string', description: 'Repository name, without the owner prefix.' },
        ref: { type: 'string', description: 'Optional branch, tag, or commit SHA. Defaults to the default branch.' },
      },
      required: ['owner', 'repo'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'path', 'htmlUrl', 'sizeBytes', 'content', 'truncated'],
        properties: {
          name: { type: 'string' },
          path: { type: 'string' },
          htmlUrl: { type: 'string' },
          sizeBytes: { type: 'integer' },
          content: { type: 'string' },
          truncated: { type: 'boolean' },
        },
      },
      render(_args, value) {
        const notice = value.truncated ? `\n\n[README truncated at ${MAX_README_CHARS} characters; read ${value.htmlUrl} for the rest]` : ''
        return [{ type: 'text', text: `${value.path} (${value.htmlUrl})\n\n${value.content}${notice}` }]
      },
    },
    presentCall(args) {
      return { card: 'generic', title: `Read README: ${args.owner}/${args.repo}`, kind: 'fetch', rawInput: args }
    },
    async execute(args, exec) {
      const ref = typeof args?.ref === 'string' && args.ref.trim() !== '' ? args.ref.trim() : undefined
      const query = ref === undefined ? '' : `?ref=${encodeURIComponent(ref)}`
      const body = await githubRequest(`/repos/${repoPath(args)}/readme${query}`, { token, signal: exec.signal })
      const encoded = typeof body?.content === 'string' ? body.content : ''
      const content = body?.encoding === 'base64' ? Buffer.from(encoded, 'base64').toString('utf8') : encoded
      const truncated = content.length > MAX_README_CHARS
      return {
        name: typeof body?.name === 'string' ? body.name : '',
        path: typeof body?.path === 'string' ? body.path : '',
        htmlUrl: typeof body?.html_url === 'string' ? body.html_url : '',
        sizeBytes: typeof body?.size === 'number' ? body.size : Buffer.byteLength(content, 'utf8'),
        content: truncated ? content.slice(0, MAX_README_CHARS) : content,
        truncated,
      }
    },
  })
}
