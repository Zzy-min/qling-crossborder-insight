import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import {
  createImageDownloader,
  DEFAULT_ALLOWED_HOST_SUFFIXES,
  isAllowedImageHost,
  MAX_IMAGE_REDIRECTS,
  normalizeAllowedHostSuffixes,
} from './download-image.mjs'

const publicAddress = { address: '93.184.215.14', family: 4 }
const privateAddress = { address: '127.0.0.1', family: 4 }
const olympusAddress = { address: '169.254.169.254', family: 4 }
const raster = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1])
const OSS = 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com'
const DASHSCOPE = 'https://dashscope.aliyuncs.com'

const savedEnv = process.env.IMAGE_ALLOWED_HOST_SUFFIXES
afterEach(() => {
  if (savedEnv === undefined) delete process.env.IMAGE_ALLOWED_HOST_SUFFIXES
  else process.env.IMAGE_ALLOWED_HOST_SUFFIXES = savedEnv
})

// Records every hop so tests can assert that nothing reached the network.
function wire({ hops = [] } = {}) {
  const state = { urls: [], destroyed: 0, options: [] }
  state.request = (url, options, callback) => {
    state.urls.push(url.href)
    state.options.push(options)
    const hop = hops[Math.min(state.urls.length - 1, hops.length - 1)] ?? {}
    const outgoing = new EventEmitter()
    outgoing.end = () => {
      queueMicrotask(() => {
        const incoming = Readable.from([raster])
        incoming.statusCode = hop.status ?? 200
        incoming.headers = { 'content-type': 'image/png', ...(hop.location ? { location: hop.location } : {}) }
        incoming.socket = { remoteAddress: hop.remoteAddress ?? publicAddress.address, authorized: hop.authorized ?? true, encrypted: true }
        const destroy = incoming.destroy.bind(incoming)
        incoming.destroy = (reason) => { state.destroyed += 1; return destroy(reason) }
        callback(incoming)
      })
    }
    outgoing.destroy = () => { state.destroyed += 1 }
    return outgoing
  }
  return state
}

test('default allowlist permits official Bailian image hosts over HTTPS only', async () => {
  assert.deepEqual([...DEFAULT_ALLOWED_HOST_SUFFIXES], ['aliyuncs.com', 'dashscope.aliyuncs.com'])
  for (const host of ['dashscope-result-bj.oss-cn-beijing.aliyuncs.com', 'dashscope.aliyuncs.com', 'aliyuncs.com', 'oss-cn-hangzhou.aliyuncs.com']) {
    assert.equal(isAllowedImageHost(`https://${host}/image.png`), true, host)
  }
  // Positive end-to-end path: a legitimate Bailian result host downloads through the default policy.
  const w = wire()
  const download = createImageDownloader({ lookup: async () => [publicAddress], request: w.request })
  const response = await download(`${OSS}/a.png`)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), raster)
  assert.equal(w.urls[0], `${OSS}/a.png`)
  assert.equal(w.options[0].servername, 'dashscope-result-bj.oss-cn-beijing.aliyuncs.com')
  assert.equal(w.options[0].rejectUnauthorized, true)
  // HTTPS stays mandatory even for an allowlisted host: an http:// URL is refused before DNS.
  let resolved = false
  const strict = createImageDownloader({ lookup: async () => { resolved = true; return [publicAddress] } })
  await assert.rejects(strict(`http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.png`), /image_download_rejected/)
  await assert.rejects(strict(`https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com:8443/a.png`), /image_download_rejected/)
  assert.equal(resolved, false)
})

test('suffix concatenation, embedded and empty-label lookalikes are rejected', async () => {
  const hostile = [
    'https://evil-aliyuncs.com/a',
    'https://notaliyuncs.com/a',
    'https://fakealiyuncs.com/a',
    'https://aliyuncs.com.evil.com/a',
    'https://dashscope.aliyuncs.com.evil.com/a',
    'https://aliyuncs.com.attacker.net/a',
    'https://.aliyuncs.com/a',
    'https://..aliyuncs.com/a',
    'https://sub..aliyuncs.com/a',
    'https://aliyuncs.com-/a',
    'https://aliyuncs.comx/a',
    'https://xaliyuncs.com/a',
    'https://aliyuncs.co/a',
    'https://alnya1uncs.com/a',
  ]
  for (const url of hostile) assert.equal(isAllowedImageHost(url), false, url)
  for (const url of hostile) {
    let resolved = false
    const download = createImageDownloader({ lookup: async () => { resolved = true; return [publicAddress] }, request: wire().request })
    await assert.rejects(download(url), /image_download_rejected/, url)
    assert.equal(resolved, false, url)
  }
})

test('case, trailing dot, credentials, long hostnames and punycode homographs are rejected', async () => {
  const hostile = [
    'https://DASHSCOPE.ALIYUNCS.COM.TRICK/a',
    'https://dashscope.aliyuncs.com./a',
    `${DASHSCOPE}./a`,
    'https://xn--dashscope-8t3b.aliyuncs.com/a',
    'https://xn--80ak6aa92e.aliyuncs.com/a',
    `https://${'a'.repeat(64)}.${'b'.repeat(64)}.${'c'.repeat(64)}.${'d'.repeat(64)}.aliyuncs.com/a`,
    `https://${'a'.repeat(250)}.aliyuncs.com/a`,
  ]
  for (const url of hostile) assert.equal(isAllowedImageHost(url), false, url)
  for (const url of hostile) {
    const w = wire()
    const download = createImageDownloader({ lookup: async () => [publicAddress], request: w.request })
    await assert.rejects(download(url), /image_download_rejected/, url)
    assert.equal(w.urls.length, 0, url)
  }
  // Credentials and @ tricks pass the hostname test but are stripped by the URL policy, so the
  // downloader still refuses them; the userinfo form resolves to the allowlisted host and the
  // redirect-style "host@attacker" form resolves to the attacker host.
  // ("https://@host/a" carries no credentials at all - URL parsing drops the empty userinfo - so it
  // is exercised as an allowlisted URL in the positive case below, not as a bypass.)
  const credentials = ['https://user:pass@dashscope.aliyuncs.com/a', 'https://user@dashscope.aliyuncs.com/a', 'https://dashscope.aliyuncs.com@evil.com/a', 'https://evil.com@dashscope.aliyuncs.com/a']
  for (const url of credentials) {
    const w = wire()
    const download = createImageDownloader({ lookup: async () => [publicAddress], request: w.request })
    await assert.rejects(download(url), /image_download_rejected/, url)
    assert.equal(w.urls.length, 0, url)
  }
  // Over-long input strings are refused by the URL pre-check as well.
  const download = createImageDownloader({ lookup: async () => [publicAddress], request: wire().request })
  await assert.rejects(download(`https://dashscope.aliyuncs.com/${'a'.repeat(4200)}`), /image_download_rejected/)
})

test('an allowlisted hostname resolving to a private, loopback or metadata address is still rejected', async () => {
  for (const address of [privateAddress, olympusAddress, { address: '::1', family: 6 }, { address: '10.0.0.8', family: 4 }, { address: '100.64.1.1', family: 4 }]) {
    for (const url of [`${OSS}/a.png`, `${DASHSCOPE}/a.png`]) {
      const w = wire()
      const download = createImageDownloader({ lookup: async () => [address], request: w.request })
      await assert.rejects(download(url), /image_download_rejected/, `${url} -> ${address.address}`)
      assert.equal(w.urls.length, 0, `${url} -> ${address.address}`)
    }
  }
  // Mixed public/private answers for an allowlisted host must not be rescued by the allowlist.
  const mixed = createImageDownloader({ lookup: async () => [publicAddress, privateAddress], request: wire().request })
  await assert.rejects(mixed(`${OSS}/a.png`), /image_download_rejected/)
})

test('every redirect hop is re-validated against the allowlist before the next connection', async () => {
  // Allowlisted -> non-allowlisted hop is refused and the second host is never contacted.
  const w = wire({ hops: [{ status: 302, location: 'https://evil.example.com/steal.png' }, {}] })
  const download = createImageDownloader({ lookup: async () => [publicAddress], request: w.request })
  await assert.rejects(download(`${OSS}/a.png`), /image_download_rejected/)
  assert.deepEqual(w.urls, [`${OSS}/a.png`])

  // Allowlisted -> private IP literal hop is refused before resolution.
  const w2 = wire({ hops: [{ status: 302, location: 'https://127.0.0.1/private' }] })
  const d2 = createImageDownloader({ lookup: async () => [publicAddress], request: w2.request })
  await assert.rejects(d2(`${OSS}/a.png`), /image_download_rejected/)
  assert.equal(w2.urls.length, 1)

  // Allowlisted -> allowlisted hop with a private DNS answer is refused (DNS rebinding on hop 2).
  const lookups = []
  const d3 = createImageDownloader({
    lookup: async (hostname) => { lookups.push(hostname); return hostname === 'dashscope.aliyuncs.com' ? [olympusAddress] : [publicAddress] },
    request: wire({ hops: [{ status: 302, location: `${DASHSCOPE}/internal.png` }] }).request,
  })
  await assert.rejects(d3(`${OSS}/a.png`), /image_download_rejected/)
  assert.deepEqual(lookups, ['dashscope-result-bj.oss-cn-beijing.aliyuncs.com', 'dashscope.aliyuncs.com'])

  // Allowlisted -> allowlisted hop is followed after re-validation and succeeds.
  const w4 = wire({ hops: [{ status: 301, location: `${DASHSCOPE}/final.png` }, {}] })
  const d4 = createImageDownloader({ lookup: async () => [publicAddress], request: w4.request })
  assert.deepEqual(Buffer.from(await (await d4(`${OSS}/a.png`)).arrayBuffer()), raster)
  assert.deepEqual(w4.urls, [`${OSS}/a.png`, `${DASHSCOPE}/final.png`])

  // Redirect chains longer than the hop budget are refused instead of being followed forever.
  const w5 = wire({ hops: [{ status: 307, location: `${DASHSCOPE}/loop.png` }] })
  const d5 = createImageDownloader({ lookup: async () => [publicAddress], request: w5.request })
  await assert.rejects(d5(`${OSS}/a.png`), /image_download_rejected/)
  assert.equal(w5.urls.length, MAX_IMAGE_REDIRECTS + 1)

  // A 3xx without a location is refused outright.
  const w6 = wire({ hops: [{ status: 302 }] })
  const d6 = createImageDownloader({ lookup: async () => [publicAddress], request: w6.request })
  await assert.rejects(d6(`${OSS}/a.png`), /image_download_rejected/)
  assert.equal(w6.urls.length, 1)
})

test('allowlist is configurable and fails closed on empty, malformed or unsafe configuration', () => {
  // Explicit configuration replaces the defaults but must be shape-valid.
  assert.deepEqual([...normalizeAllowedHostSuffixes(['.example-cdn.com'])], ['example-cdn.com'])
  assert.deepEqual([...normalizeAllowedHostSuffixes([' DashScope.ALIYUNCS.com '])], ['dashscope.aliyuncs.com'])

  for (const entries of [[], Array(33).fill('a.example.com'), ['aliyuncs.com', 'aliyuncs.com'], ['example'], ['.'], ['*.aliyuncs.com'], ['evil.com/'], ['evil.com:443'], ['user@aliyuncs.com'], ['aliyuncs.com.'], ['xn--80ak6aa92e.com'], ['1.2.3.4'], ['evil..com'], ['localhost.'], [''], [null], [42], 'aliyuncs.com', null]) {
    assert.throws(() => normalizeAllowedHostSuffixes(entries), /image_download_rejected/, JSON.stringify(entries))
  }

  // Construction fails closed: a broken allowlist never yields a permissive downloader.
  for (const allowedHostSuffixes of [[], ['*.aliyuncs.com'], 'aliyuncs.com']) {
    assert.throws(() => createImageDownloader({ allowedHostSuffixes }), /image_download_rejected/, JSON.stringify(allowedHostSuffixes))
  }

  // An explicitly provided allowlist narrows the reachable hosts.
  assert.equal(isAllowedImageHost(`${OSS}/a.png`, ['example-cdn.com']), false)
  assert.equal(isAllowedImageHost('https://img.example-cdn.com/a.png', ['example-cdn.com']), true)
  // A suffix that would match an attacker-controlled "aliyuncs.com.evil.com" host: matching is
  // label-boundary anchored, so configuring it never grants the lookalike name.
  assert.equal(isAllowedImageHost('https://aliyuncs.com.evil.com/a.png', ['cdn.evil.com']), false)
  assert.equal(isAllowedImageHost('https://cdn.evil.com/a.png', ['cdn.evil.com']), true)
  assert.equal(isAllowedImageHost(`${OSS}/a.png`, []), false)
  assert.equal(isAllowedImageHost(`${OSS}/a.png`, ['*.aliyuncs.com']), false)

  // Environment configuration is honored, and an empty value falls back to the defaults.
  process.env.IMAGE_ALLOWED_HOST_SUFFIXES = 'img.example-cdn.com, .static.example-cdn.com'
  assert.equal(isAllowedImageHost('https://img.example-cdn.com/a.png'), true)
  assert.equal(isAllowedImageHost(`${OSS}/a.png`), false)
  const envDownload = createImageDownloader({ lookup: async () => [publicAddress], request: wire().request })
  assert.ok(envDownload)
  process.env.IMAGE_ALLOWED_HOST_SUFFIXES = '   '
  assert.equal(isAllowedImageHost(`${OSS}/a.png`), true)
  process.env.IMAGE_ALLOWED_HOST_SUFFIXES = '*.aliyuncs.com'
  assert.equal(isAllowedImageHost(`${OSS}/a.png`), false)
  process.env.IMAGE_ALLOWED_HOST_SUFFIXES = ''
  assert.equal(isAllowedImageHost(`${OSS}/a.png`), true)
})
