import { createHash } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { isPublicImageAddress } from './download-image.mjs'

const NON_LEGAL_ADVICE_NOTICE = '合规 URL 抓取仅用于追踪官方页面变更摘要，不构成法律意见或准入认证。'

function ssrfRejected(reason = 'ssrf_blocked') {
  return Object.assign(new Error(`compliance_url_rejected:${reason}`), { reason })
}

/**
 * Validates that a compliance policy URL is strict HTTPS, credential-free,
 * non-local, and resolves exclusively to public routable IP addresses.
 */
export async function assertSafeComplianceUrl(rawUrl, { lookup = dnsLookup } = {}) {
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    throw ssrfRejected('invalid_url')
  }
  if (url.protocol !== 'https:') throw ssrfRejected('https_required')
  if (url.username || url.password) throw ssrfRejected('credentials_forbidden')
  if (url.port && url.port !== '443') throw ssrfRejected('custom_port_forbidden')

  const host = url.hostname.toLowerCase()
  if (
    !host ||
    !host.includes('.') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw ssrfRejected('local_host_forbidden')
  }
  if (isIP(host.replace(/^\[|\]$/g, '')) && !isPublicImageAddress(host.replace(/^\[|\]$/g, ''))) {
    throw ssrfRejected('private_ip_forbidden')
  }

  const resolved = await lookup(host, { all: true })
  if (!Array.isArray(resolved) || resolved.length === 0) {
    throw ssrfRejected('dns_empty')
  }
  for (const entry of resolved) {
    if (!entry?.address || !isPublicImageAddress(entry.address)) {
      throw ssrfRejected('private_dns_target')
    }
  }
  return url
}

export async function fetchComplianceSnapshot(policy, {
  fetcher = fetch.bind(globalThis),
  lookup = dnsLookup,
  timeoutMs = 10_000,
  now = () => Date.now(),
} = {}) {
  const safeUrl = await assertSafeComplianceUrl(policy.sourceUrl, { lookup })
  const response = await fetcher(safeUrl.toString(), {
    method: 'GET',
    redirect: 'error',
    headers: {
      'User-Agent': 'Qling-Compliance-Monitor/2.0',
      Accept: 'text/html,application/json,text/plain',
    },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) {
    throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status })
  }
  const text = await response.text()
  const normalized = text.replace(/\s+/g, ' ').trim().slice(0, 500_000)
  const digest = createHash('sha256').update(normalized, 'utf8').digest('hex')
  return {
    policyId: policy.policyId,
    sourceUrl: safeUrl.toString(),
    digest,
    etag: response.headers?.get?.('etag') ?? null,
    lastModified: response.headers?.get?.('last-modified') ?? null,
    checkedAtMs: now(),
    notice: NON_LEGAL_ADVICE_NOTICE,
  }
}

export async function checkComplianceUpdates(policies, previousDigests = {}, options = {}) {
  const results = []
  for (const policy of policies) {
    try {
      const snap = await fetchComplianceSnapshot(policy, options)
      const prev = previousDigests?.[policy.policyId] ?? null
      const status = prev === null ? 'initialized' : prev === snap.digest ? 'unchanged' : 'changed'
      results.push({ ...snap, status, previousDigest: prev })
    } catch (error) {
      results.push({
        policyId: policy.policyId,
        sourceUrl: policy.sourceUrl,
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
        notice: NON_LEGAL_ADVICE_NOTICE,
      })
    }
  }
  return results
}
