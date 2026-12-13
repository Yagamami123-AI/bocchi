/**
 * Domestic GitHub mirrors for downloads that would otherwise fail or crawl in
 * mainland China (raw.githubusercontent.com / github.com assets are throttled
 * or blocked there).
 *
 * How it works: an axios request interceptor detects GitHub URLs (raw files,
 * repo archives, release assets, the API) and attaches a list of candidate
 * URLs (domestic mirrors first, then the original). A custom adapter then
 * requests ALL candidates at once and resolves with the first one that answers
 * with a usable response, immediately aborting the rest. A genuine 404/403 from
 * every candidate is still surfaced to the caller, so "missing skin" detection
 * keeps working — but the user is never stuck on one slow mirror.
 *
 * Import this module once (e.g. from src/main/index.ts) and every existing
 * download call site benefits without further edits.
 */
import axios from 'axios'
import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios'

/// ghproxy-style accelerators: they take the full original URL after their host.
const PROXY_MIRRORS = [
  'https://ghfast.top',
  'https://gh-proxy.com',
  'https://ghproxy.net',
  'https://github.moeyy.xyz',
  'https://gh.llkk.cc',
  'https://mirror.ghproxy.com'
]

/// Full-site mirrors: replace the github.com host directly (release assets too).
const HOST_SWAPS = ['https://kkgithub.com']

/// jsDelivr's CDN edges (which of them answers varies by network in China).
const CDN_MIRRORS = ['https://cdn.jsdelivr.net', 'https://gcore.jsdelivr.net', 'https://fastly.jsdelivr.net']

const CANDIDATES = Symbol('mirror candidates')

interface MirrorConfig extends InternalAxiosRequestConfig {
  [CANDIDATES]?: string[]
}

function dedupe(list: string[]): string[] {
  return [...new Set(list)]
}

function swapHost(url: string, host: string): string {
  return url.replace(/^https?:\/\/github\.com/, host)
}

/**
 * Returns the list of URLs to race for `url`, or null when `url` is not a
 * GitHub URL (no mirroring applies).
 */
export function buildCandidates(url: string): string[] | null {
  // raw.githubusercontent.com/<owner>/<repo>/<branch>/<path...>
  let m = url.match(/^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/)
  if (m) {
    const [, owner, repo, branch, path] = m
    const raw = `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${path}`
    const list: string[] = []
    for (const p of PROXY_MIRRORS) list.push(`${p}/${raw}`)
    // jsDelivr only understands a plain branch ref; skip the CDN rewrite when
    // the URL uses a full ref like "refs/heads/main" (proxy mirrors handle it).
    if (branch !== 'refs') {
      for (const c of CDN_MIRRORS) list.push(`${c}/gh/${owner}/${repo}@${branch}/${path}`)
    }
    list.push(raw)
    return dedupe(list)
  }

  // github.com/<owner>/<repo>/archive/refs/heads/<branch>.tar.gz (or .zip)
  m = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/archive\/.+$/)
  if (m) {
    const list: string[] = []
    for (const p of PROXY_MIRRORS) list.push(`${p}/${url}`)
    for (const h of HOST_SWAPS) list.push(swapHost(url, h))
    list.push(url)
    return dedupe(list)
  }

  // github.com/<owner>/<repo>/releases/download/<tag>/<file>
  // Release assets are served by the proxy mirrors, full-site mirrors, and the
  // original (jsDelivr does not serve release assets).
  m = url.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\/.+$/)
  if (m) {
    const list: string[] = []
    for (const p of PROXY_MIRRORS) list.push(`${p}/${url}`)
    for (const h of HOST_SWAPS) list.push(swapHost(url, h))
    list.push(url)
    return dedupe(list)
  }

  // api.github.com — used to look up release info before downloading. Only
  // gh-proxy.com forwards it (the other proxies reject it), so it is tried
  // first and the official API is the fallback.
  m = url.match(/^https?:\/\/api\.github\.com\/.+$/)
  if (m) {
    const list: string[] = []
    if (PROXY_MIRRORS.includes('https://gh-proxy.com')) list.push(`https://gh-proxy.com/${url}`)
    list.push(url)
    return dedupe(list)
  }

  return null
}

// Attach candidate URLs in a request interceptor so all detection logic lives
// in one place; the adapter below consumes them.
axios.interceptors.request.use((config) => {
  if ((config as MirrorConfig)[CANDIDATES]) return config
  const url = config.url
  if (!url) return config
  const cands = buildCandidates(url)
  if (cands && cands.length > 1) {
    ;(config as MirrorConfig)[CANDIDATES] = cands
    // Cap each candidate so a hung mirror gives up quickly instead of holding
    // the request open for minutes.
    if (!config.timeout) config.timeout = 45000
  }
  return config
})

// The real underlying transport (Node http adapter). We bypass interceptors for
// the individual candidate requests to avoid re-processing them.
const httpAdapter = axios.getAdapter(['http', 'xhr'])

function isUsable(res: AxiosResponse): boolean {
  const status = res.status
  if (status < 200 || status >= 300) return false
  // A mirror may answer 200 with a tiny error/placeholder page for release
  // assets; treat suspiciously small non-stream bodies as unusable so the race
  // keeps going. Streamed responses (skin/tool downloads) are accepted on
  // status alone — their real size is checked by the caller.
  const ct = String(res.headers['content-type'] || '')
  const smallHtml =
    status === 200 &&
    !ct.includes('application/octet-stream') &&
    !ct.includes('application/zip') &&
    !ct.includes('application/json') &&
    (ct.includes('text/html') || res.headers['content-length'] === '0')
  return !smallHtml
}

axios.defaults.adapter = (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
  const cands = (config as MirrorConfig)[CANDIDATES]
  if (!cands || cands.length <= 1) {
    return httpAdapter(config)
  }

  const controllers = cands.map(() => new AbortController())
  let winner = -1

  const tasks = cands.map((url, i) => {
    const cfg: InternalAxiosRequestConfig = { ...config, url, signal: controllers[i].signal }
    delete (cfg as MirrorConfig)[CANDIDATES]
    return httpAdapter(cfg)
      .then((res) => {
        if (winner !== -1) {
          controllers[i].abort()
          return null
        }
        if (isUsable(res)) {
          winner = i
          for (let j = 0; j < cands.length; j++) if (j !== i) controllers[j].abort()
          return res
        }
        // Non-2xx or a placeholder body: this candidate is no good, let the
        // race continue with the others.
        controllers[i].abort()
        throw Object.assign(new Error(`mirror ${i} unusable (HTTP ${res.status})`), { response: res })
      })
      .catch((err) => {
        if (winner !== -1) return null // another candidate already won
        throw err
      })
  })

  return Promise.any(tasks)
    .then((res) => res as AxiosResponse)
    .catch((agg: unknown) => {
      const errors: unknown[] =
        agg && typeof agg === 'object' && 'errors' in (agg as Record<string, unknown>)
          ? ((agg as { errors: unknown[] }).errors)
          : [agg]
      // Surface the most meaningful failure: one that carried a response (e.g. a
      // real 404) over a plain network error, so callers keep their 404 logic.
      const meaningful = errors.find((e) => e && typeof e === 'object' && 'response' in (e as Record<string, unknown>)) || errors[0]
      return Promise.reject(meaningful)
    })
}
