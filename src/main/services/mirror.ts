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
 * For large binaries (>2 MB) the file is split into parallel ranged segments,
 * each raced across the mirrors independently, then reassembled. Public proxies
 * throttle a *single connection* to ~50 KB/s; several connections multiply the
 * throughput. If ranges aren't supported it falls back to a normal race.
 *
 * Import this module once (e.g. from src/main/index.ts) and every existing
 * download call site benefits without further edits.
 */
import axios from 'axios'
import type { AxiosResponse, InternalAxiosRequestConfig } from 'axios'
import { PassThrough } from 'stream'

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

// Files bigger than this are split into parallel segments. Public proxies often
// throttle a *single connection* to ~50 KB/s, so one fast mirror still takes
// minutes for a 34 MB tool; several connections (each racing its own fastest
// mirror) multiply the throughput.
const SEGMENT_THRESHOLD = 2 * 1024 * 1024
const SEGMENTS = 4

function plainHeaders(h: unknown): Record<string, string> {
  if (!h) return {}
  if (typeof (h as { toJSON?: () => Record<string, string> }).toJSON === 'function') {
    return (h as { toJSON: () => Record<string, string> }).toJSON()
  }
  return { ...(h as Record<string, string>) }
}

// axios' `headers` field is typed as the AxiosHeaders class instance, so a plain
// object literal does not typecheck. Build a real instance merging the existing
// headers with a few extra keys (e.g. a Range request).
function mergeHeaders(
  base: unknown,
  extra: Record<string, string>
): InternalAxiosRequestConfig['headers'] {
  const h = new axios.AxiosHeaders(plainHeaders(base))
  for (const [k, v] of Object.entries(extra)) h.set(k, v)
  return h
}

function isUsable(res: AxiosResponse): boolean {
  const status = res.status
  if (status < 200 || status >= 300) return false
  // A mirror may answer 200 with a tiny error/placeholder page; skip it so the
  // race keeps going. Real binaries are octet-stream/zip or come as a stream.
  const ct = String(res.headers['content-type'] || '')
  const smallHtml =
    status === 200 &&
    !ct.includes('application/octet-stream') &&
    !ct.includes('application/zip') &&
    !ct.includes('application/json') &&
    (ct.includes('text/html') || res.headers['content-length'] === '0')
  return !smallHtml
}

/**
 * Fires every candidate at once, resolves with the first usable response and
 * aborts the rest. Used both for small downloads and for each segment.
 */
function raceRequest(
  base: InternalAxiosRequestConfig,
  overrides: Partial<InternalAxiosRequestConfig> = {}
): Promise<AxiosResponse> {
  const config = { ...base, ...overrides } as InternalAxiosRequestConfig
  const cands = (config as MirrorConfig)[CANDIDATES]
  const urls = cands && cands.length > 1 ? cands : [config.url!]

  const controllers = urls.map(() => new AbortController())
  let winner = -1

  const tasks = urls.map((url, i) => {
    const cfg: InternalAxiosRequestConfig = {
      ...config,
      url,
      signal: controllers[i].signal,
      maxContentLength: Infinity,
      maxBodyLength: Infinity
    }
    delete (cfg as MirrorConfig)[CANDIDATES]
    return httpAdapter(cfg)
      .then((res) => {
        if (winner !== -1) {
          controllers[i].abort()
          return null
        }
        if (isUsable(res)) {
          winner = i
          for (let j = 0; j < urls.length; j++) if (j !== i) controllers[j].abort()
          return res
        }
        controllers[i].abort()
        throw Object.assign(new Error(`mirror ${i} unusable (HTTP ${res.status})`), { response: res })
      })
      .catch((err) => {
        if (winner !== -1) return null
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
      const meaningful =
        errors.find((e) => e && typeof e === 'object' && 'response' in (e as Record<string, unknown>)) || errors[0]
      return Promise.reject(meaningful)
    })
}

function parseTotal(res: AxiosResponse): number {
  const cr = String(res.headers['content-range'] || '')
  const m = cr.match(/\/(\d+)$/)
  if (m) return parseInt(m[1], 10)
  const cl = res.headers['content-length']
  if (cl) return parseInt(String(cl), 10)
  return 0
}

function makeResponse(
  config: InternalAxiosRequestConfig,
  status: number,
  total: number,
  data: unknown
): AxiosResponse {
  return {
    data,
    status,
    statusText: 'OK',
    headers: { ...plainHeaders(config.headers), 'content-length': String(total) },
    config,
    request: {}
  } as unknown as AxiosResponse
}

/**
 * For large binary downloads: probe the total size, split into SEGMENTS parts,
 * download every part in parallel (each part races the mirrors on its own),
 * then reassemble in order. If anything goes wrong it falls back to a normal
 * single-connection race so the caller never breaks.
 */
async function segmentedDownload(config: InternalAxiosRequestConfig, total: number): Promise<AxiosResponse> {
  const segSize = Math.ceil(total / SEGMENTS)
  const bufs: (Buffer | null)[] = new Array(SEGMENTS).fill(null)
  let loaded = 0

  const report = () => {
    if (typeof config.onDownloadProgress === 'function') {
      config.onDownloadProgress({ loaded, total } as never)
    }
  }

  const tasks = Array.from({ length: SEGMENTS }, (_, i) => {
    const start = i * segSize
    const end = Math.min(total - 1, start + segSize - 1)
    return (async () => {
      let lastErr: unknown
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await raceRequest(config, {
            responseType: 'arraybuffer',
            headers: mergeHeaders(config.headers, { Range: `bytes=${start}-${end}` }),
            timeout: 90000
          })
          // Range must be honoured: a 200 (full file) here would be wrong.
          if (res.status !== 206) {
            lastErr = Object.assign(new Error('range not supported'), { response: res })
            continue
          }
          const cr = String(res.headers['content-range'] || '')
          const m = cr.match(/^bytes (\d+)-(\d+)\/(\d+)/)
          if (!m || parseInt(m[1], 10) !== start) {
            lastErr = new Error('range mismatch')
            continue
          }
          const buf = Buffer.from(res.data as ArrayBuffer)
          bufs[i] = buf
          loaded += buf.length
          report()
          return
        } catch (e) {
          lastErr = e
        }
      }
      throw lastErr ?? new Error('segment download failed')
    })()
  })

  await Promise.all(tasks)

  const full = Buffer.concat(bufs.filter((b): b is Buffer => b !== null))
  if (full.length !== total) {
    throw new Error(`size mismatch: got ${full.length}, expected ${total}`)
  }

  const rt = config.responseType
  if (rt === 'stream') {
    const pt = new PassThrough()
    // Defer writing so the caller can attach a pipe first.
    setImmediate(() => {
      pt.write(full)
      pt.end()
    })
    return makeResponse(config, 200, total, pt)
  }

  const ab = full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength) as ArrayBuffer
  return makeResponse(config, 200, total, rt === 'blob' ? new Blob([ab]) : ab)
}

async function smartDownload(config: InternalAxiosRequestConfig): Promise<AxiosResponse> {
  const rt = config.responseType
  const isBinary = rt === 'stream' || rt === 'arraybuffer' || rt === 'blob'

  // Probe the file size with a 1-byte ranged request raced across the mirrors.
  let total = 0
  try {
    const probe = await raceRequest(config, {
      responseType: 'arraybuffer',
      headers: mergeHeaders(config.headers, { Range: 'bytes=0-0' }),
      timeout: 30000
    })
    total = parseTotal(probe)
  } catch {
    total = 0
  }

  if (isBinary && total > SEGMENT_THRESHOLD) {
    try {
      return await segmentedDownload(config, total)
    } catch {
      // Fall through to a plain single-connection race.
    }
  }

  return raceRequest(config)
}

axios.defaults.adapter = (config: InternalAxiosRequestConfig): Promise<AxiosResponse> => {
  const cands = (config as MirrorConfig)[CANDIDATES]
  if (!cands || cands.length <= 1) {
    return httpAdapter(config)
  }
  return smartDownload(config)
}
