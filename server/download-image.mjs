import { lookup as dnsLookup } from 'node:dns/promises'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'

function rejected() {
  return Object.assign(new Error('image_download_rejected'), { status: 502, reason: 'image_download' })
}

function ipv6Number(address) {
  if (isIP(address) !== 6 || address.includes('.') || address.includes('%')) return null
  const halves = address.toLowerCase().split('::')
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves[1] ? halves[1].split(':') : []
  const parts = halves.length === 2 ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left
  return parts.reduce((total, part) => (total << 16n) | BigInt(`0x${part}`), 0n)
}

export function isPublicImageAddress(address) {
  const family = isIP(address)
  if (family === 4) {
    const [first, second, third] = address.split('.').map(Number)
    if (first === 0 || first === 10 || first === 127 || first >= 224) return false
    if (first === 100 && second >= 64 && second <= 127) return false
    if (first === 169 && second === 254) return false
    if (first === 172 && second >= 16 && second <= 31) return false
    if (first === 192 && (second === 168 || (second === 0 && (third === 0 || third === 2)) || (second === 88 && third === 99))) return false
    if (first === 198 && (second === 18 || second === 19 || (second === 51 && third === 100))) return false
    if (first === 203 && second === 0 && third === 113) return false
    return true
  }
  const numeric = ipv6Number(address)
  if (numeric === null || numeric >> 125n !== 1n) return false
  if (numeric >> 105n === 0x20010000000000000000000000000000n >> 105n) return false
  if (numeric >> 96n === 0x20010db8000000000000000000000000n >> 96n) return false
  if (numeric >> 112n === 0x2002n) return false
  if (numeric >> 108n === 0x3fff0000000000000000000000000000n >> 108n) return false
  return true
}

function addressIdentity(address) {
  if (address.startsWith('::ffff:') && isIP(address.slice(7)) === 4) return `4:${address.slice(7)}`
  return isIP(address) === 4 ? `4:${address}` : `6:${ipv6Number(address)}`
}

const MAX_HOSTNAME_LENGTH = 253
const LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

export const DEFAULT_ALLOWED_HOST_SUFFIXES = Object.freeze(['aliyuncs.com', 'dashscope.aliyuncs.com'])

// Normalizes one configured suffix entry. Anything ambiguous, empty, punycoded or dotted at
// the edges is rejected so a broken configuration can never widen the allowlist.
function normalizeHostSuffix(entry) {
  if (typeof entry !== 'string') throw rejected()
  let value = entry.trim()
  if (!value || Buffer.byteLength(value, 'utf8') > MAX_HOSTNAME_LENGTH) throw rejected()
  // A leading dot is a common way of writing "*.example.com"; strip exactly one.
  if (value.startsWith('.')) value = value.slice(1)
  value = value.toLowerCase()
  // A trailing dot would silently turn "evil.com." into a suffix test on "evil.com".
  if (value.endsWith('.') || value.includes('*') || value.includes('/') || value.includes(':') || value.includes('@') || value.includes('\\')) throw rejected()
  if (!/[.]/.test(value)) throw rejected()
  const labels = value.split('.')
  if (labels.length < 2) throw rejected()
  for (const label of labels) {
    // Rejects every punycode/IDN presentation (xn--, uppercase Xn--, mixed forms) and any
    // character outside the LDH alphabet, so homograph suffixes cannot be configured.
    if (!LABEL_PATTERN.test(label) || label.startsWith('xn--') || isIP(label)) throw rejected()
  }
  if (isIP(value)) throw rejected()
  const forbiddenLabels = /(^localhost$|\\.localhost$|\\.local$|\\.internal$)/
  if (forbiddenLabels.test(value)) throw rejected()
  return value
}

export function normalizeAllowedHostSuffixes(entries) {
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > 32) throw rejected()
  const normalized = entries.map(normalizeHostSuffix)
  if (new Set(normalized).size !== normalized.length) throw rejected()
  return Object.freeze(normalized)
}

// Reads the allowlist from configured argument, then the environment variable, then the default.
// A malformed value (not a list) is a hard failure instead of a silent fallback to the default.
export function resolveAllowedHostSuffixes(configured) {
  if (configured !== undefined && configured !== null) return normalizeAllowedHostSuffixes(configured)
  const raw = typeof process?.env?.IMAGE_ALLOWED_HOST_SUFFIXES === 'string' ? process.env.IMAGE_ALLOWED_HOST_SUFFIXES : ''
  if (!raw.trim()) return normalizeAllowedHostSuffixes(DEFAULT_ALLOWED_HOST_SUFFIXES)
  const parsed = raw.split(',').map(item => item.trim()).filter(Boolean)
  return normalizeAllowedHostSuffixes(parsed)
}

function matchesAllowedHost(hostname, suffixes) {
  if (!suffixes.length) return false
  if (typeof hostname !== 'string' || !hostname || hostname.length > MAX_HOSTNAME_LENGTH) return false
  // Case is normalized on purpose: DNS is case-insensitive, so "DASHSCOPE.ALIYUNCS.COM" is the
  // same host as its lowercase form and must not be used as an allowlist bypass.
  const lowered = hostname.toLowerCase()
  if (lowered.endsWith('.') || lowered.includes('*')) return false
  const labels = lowered.split('.')
  // Every label must be LDH - this kills numeric-looking, punycoded (xn--) and empty labels,
  // which is what stops the ".*aliyuncs.com"-style homograph bypasses.
  for (const label of labels) {
    if (!LABEL_PATTERN.test(label) || label.startsWith('xn--')) return false
  }
  return suffixes.some(suffix => lowered === suffix || lowered.endsWith('.' + suffix))
}

export function isAllowedImageHost(value, allowedHostSuffixes) {
  let suffixes
  // No default parameter on purpose: an omitted argument must still honour the environment
  // configuration, and any invalid configuration must evaluate to "not allowed".
  try { suffixes = resolveAllowedHostSuffixes(allowedHostSuffixes) }
  catch { return false }
  let hostname
  try {
    const raw = typeof value === 'string' ? value : String(value ?? '')
    if (!raw) return false
    hostname = /:\/\//.test(raw) ? new URL(raw).hostname : raw
  } catch { return false }
  return matchesAllowedHost(hostname, suffixes)
}

function checkedUrl(value, allowedHostSuffixes) {
  if (typeof value !== 'string' || value.length > 4096) throw rejected()
  const url = new URL(value)
  const hostname = url.hostname.replace(/\.$/, '')
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') || isIP(hostname.replace(/^\[|\]$/g, '')) || !hostname.includes('.') || /(^localhost$|\.localhost$|\.local$|\.internal$)/i.test(hostname)) throw rejected()
  // The allowlist is re-evaluated for every URL handed to this function - including each
  // redirect hop - and it never weakens the address checks that run afterwards.
  if (!matchesAllowedHost(url.hostname, allowedHostSuffixes)) throw rejected()
  return url
}

async function resolveWithSignal(lookup, hostname, signal) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal?.addEventListener('abort', abort, { once: true })
    Promise.resolve().then(() => lookup(hostname, { all: true, verbatim: true })).then(resolve, reject).finally(() => signal?.removeEventListener('abort', abort))
  })
}

// One fully validated hop: allowlist -> address policy -> pinned TLS request -> socket re-check.
function fetchHop({ url, lookup, request, signal }) {
  return (async () => {
    let addresses
    try { addresses = await resolveWithSignal(lookup, url.hostname, signal) }
    catch { if (signal?.aborted) throw signal.reason; throw rejected() }
    signal?.throwIfAborted()
    if (!Array.isArray(addresses) || !addresses.length || addresses.length > 64 || addresses.some(item => typeof item?.address !== 'string' || !isPublicImageAddress(item.address) || isIP(item.address) !== item.family)) throw rejected()
    const selected = addresses[0]
    return new Promise((resolve, reject) => {
      let outgoing
      let incoming
      const cleanup = () => signal?.removeEventListener('abort', abort)
      const abort = () => {
        outgoing?.destroy(signal.reason)
        incoming?.destroy(signal.reason)
        reject(signal.reason)
        cleanup()
      }
      try {
        outgoing = request(url, {
          method: 'GET', agent: false, family: selected.family,
          servername: url.hostname.replace(/\.$/, ''), rejectUnauthorized: true,
          headers: { Accept: 'image/png,image/jpeg,image/webp', 'Accept-Encoding': 'identity' },
          lookup: (_hostname, options, callback) => {
            if (options?.all) callback(null, [selected])
            else callback(null, selected.address, selected.family)
          },
        }, response => {
          incoming = response
          const encoding = response.headers['content-encoding']
          if (signal?.aborted) { abort(); return }
          const status = response.statusCode
          const redirectable = status === 301 || status === 302 || status === 303 || status === 307 || status === 308
          if (redirectable) {
            // A redirect is never followed blindly: the location is handed back to the caller,
            // which re-runs the full pipeline (allowlist, port, credentials, DNS, address policy).
            // A 3xx without a location is simply refused - there is nothing to re-validate.
            response.destroy()
            cleanup()
            if (typeof response.headers.location !== 'string' || !response.headers.location) reject(rejected())
            else resolve({ redirect: response.headers.location, status })
            return
          }
          if (!response.socket?.encrypted || response.socket.authorized !== true || addressIdentity(response.socket.remoteAddress ?? '') !== addressIdentity(selected.address) || status !== 200 || (encoding && encoding !== 'identity')) {
            response.destroy()
            cleanup()
            reject(rejected())
            return
          }
          response.once('end', cleanup)
          response.once('close', cleanup)
          const headers = new Headers()
          if (typeof response.headers['content-type'] === 'string') headers.set('Content-Type', response.headers['content-type'])
          resolve({ body: new Response(Readable.toWeb(response, { strategy: { highWaterMark: 64 * 1024, size: chunk => chunk.byteLength } }), { status: 200, headers }) })
        })
        outgoing.on('error', () => { cleanup(); reject(signal?.aborted ? signal.reason : rejected()) })
        signal?.addEventListener('abort', abort, { once: true })
        if (signal?.aborted) abort()
        else outgoing.end()
      } catch (error) {
        cleanup()
        outgoing?.destroy()
        incoming?.destroy()
        reject(error)
      }
    })
  })()
}

export const MAX_IMAGE_REDIRECTS = 3

export function createImageDownloader({ lookup = dnsLookup, request = httpsRequest, allowedHostSuffixes } = {}) {
  // Validated eagerly (not per request): a malformed allowlist is a construction failure,
  // so a caller can never end up with an accidentally empty-or-throwing policy at call time.
  const suffixes = resolveAllowedHostSuffixes(allowedHostSuffixes)
  return async (value, { signal } = {}) => {
    let current = value
    for (let hop = 0; hop <= MAX_IMAGE_REDIRECTS; hop += 1) {
      const url = checkedUrl(current, suffixes)
      const result = await fetchHop({ url, lookup, request, signal })
      if (!result.redirect) return result.body
      let next
      try { next = new URL(result.redirect, url) } catch { throw rejected() }
      // Re-run the URL policy on the next hop before touching the network again.
      checkedUrl(next.href, suffixes)
      current = next.href
    }
    throw rejected()
  }
}

export const downloadPublicImage = createImageDownloader()
