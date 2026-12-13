/**
 * Renderer-side fallback for <img> tags that load their source from
 * raw.githubusercontent.com (e.g. chroma thumbnails built in championFetcher).
 * In mainland China that host is often unreachable, so on a load error the
 * image is retried through domestic mirrors automatically.
 *
 * Works globally via a capture-phase 'error' listener: no per-component edits.
 */
const PROXY_MIRRORS = ['https://ghfast.top', 'https://gh-proxy.com', 'https://ghproxy.net']
const CDN_MIRRORS = ['https://cdn.jsdelivr.net', 'https://gcore.jsdelivr.net', 'https://fastly.jsdelivr.net']

function originalUrl(url: string): string | null {
  if (/^https?:\/\/raw\.githubusercontent\.com\//.test(url)) return url
  for (const p of PROXY_MIRRORS) {
    if (url.startsWith(`${p}/`)) return url.slice(p.length + 1)
  }
  const m = url.match(/^https?:\/\/[^/]+\/gh\/([^/]+)\/([^@]+)@([^/]+)\/(.+)$/)
  if (m) return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}/${m[4]}`
  return null
}

function candidates(orig: string): string[] {
  const m = orig.match(/^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/)
  if (!m) return [orig]
  const [, owner, repo, branch, path] = m
  const list: string[] = []
  for (const p of PROXY_MIRRORS) list.push(`${p}/${orig}`)
  if (branch !== 'refs') {
    for (const c of CDN_MIRRORS) list.push(`${c}/gh/${owner}/${repo}@${branch}/${path}`)
  }
  list.push(orig)
  return [...new Set(list)]
}

const state = new WeakMap<HTMLImageElement, { orig: string; idx: number }>()

window.addEventListener(
  'error',
  (e) => {
    const target = e.target
    if (!(target instanceof HTMLImageElement)) return
    const img = target
    let s = state.get(img)
    if (!s) {
      const orig = originalUrl(img.src)
      if (!orig) return
      s = { orig, idx: 0 }
      state.set(img, s)
    }
    const list = candidates(s.orig)
    if (s.idx < list.length) {
      img.src = list[s.idx]
      s.idx += 1
    }
  },
  true
)
