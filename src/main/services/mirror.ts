/**
 * Domestic GitHub mirrors for downloads that would otherwise fail in mainland
 * China (raw.githubusercontent.com and github.com archive/refs are throttled
 * or blocked there).
 *
 * How it works: a pair of axios interceptors on the default instance. Every
 * axios request whose URL points at a GitHub raw file or a repo archive gets
 * a list of candidate URLs (domestic mirrors first, then the original). The
 * first candidate is tried; on a reachability failure (timeout / 5xx / no
 * response) the next candidate is used automatically. A real 404/403 is NOT
 * retried, so callers that rely on 404 to detect a missing skin keep working.
 *
 * Import this module once (e.g. from src/main/index.ts) and every existing
 * download call site benefits without further edits.
 */
import axios, { AxiosError, InternalAxiosRequestConfig } from 'axios'

/// ghproxy-style accelerators: they take the full original URL after their host.
const PROXY_MIRRORS = ['https://ghfast.top', 'https://gh-proxy.com', 'https://ghproxy.net']

/// jsDelivr's CDN edges (which of them answers varies by network in China).
const CDN_MIRRORS = [
  'https://cdn.jsdelivr.net',
  'https://gcore.jsdelivr.net',
  'https://fastly.jsdelivr.net'
]

const CANDIDATES = Symbol('mirror candidates')
const INDEX = Symbol('mirror index')

interface MirrorConfig extends InternalAxiosRequestConfig {
  [CANDIDATES]?: string[]
  [INDEX]?: number
}

function dedupe(list: string[]): string[] {
  return [...new Set(list)]
}

/**
 * Returns the ordered list of URLs to try for `url`, or null when `url` is not
 * a GitHub raw/archive URL (in which case no mirroring applies).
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
    list.push(url)
    return dedupe(list)
  }

  return null
}

axios.interceptors.request.use((config) => {
  // Don't re-process a config that already carries candidates (a retry)
  const already = (config as MirrorConfig)[CANDIDATES]
  if (already) return config

  const url = config.url
  if (!url) return config

  const cands = buildCandidates(url)
  if (cands && cands.length > 1) {
    ;(config as MirrorConfig)[CANDIDATES] = cands
    ;(config as MirrorConfig)[INDEX] = 0
    config.url = cands[0]
    if (!config.timeout) config.timeout = 45000
  }
  return config
})

axios.interceptors.response.use(
  (res) => res,
  (error: AxiosError) => {
    const config = error.config as MirrorConfig | undefined
    const cands = config?.[CANDIDATES]
    const idx = config?.[INDEX] ?? 0
    if (!cands || !config || idx + 1 >= cands.length) {
      return Promise.reject(error)
    }
    const status = error.response?.status
    // Retry only reachability failures. A genuine 404/403 is passed through so
    // that callers using 404 to detect a missing skin (skinDownloader) keep
    // their own fallback logic.
    const retryable = !status || status === 429 || status >= 500
    if (!retryable) return Promise.reject(error)

    config[INDEX] = idx + 1
    config.url = cands[idx + 1]
    return axios(config)
  }
)
