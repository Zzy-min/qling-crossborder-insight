import test from 'node:test'
import assert from 'node:assert/strict'
import { assertSafeComplianceUrl, checkComplianceUpdates } from './compliance-monitor.mjs'

test('assertSafeComplianceUrl blocks HTTP, credentials, localhost, and private/metadata DNS targets', async () => {
  await assert.rejects(() => assertSafeComplianceUrl('http://example.com/policy'), /https_required/)
  await assert.rejects(() => assertSafeComplianceUrl('https://user:pass@example.com/policy'), /credentials_forbidden/)
  await assert.rejects(() => assertSafeComplianceUrl('https://localhost/policy'), /local_host_forbidden/)
  await assert.rejects(
    () => assertSafeComplianceUrl('https://rebind.example/policy', { lookup: async () => [{ address: '169.254.169.254', family: 4 }] }),
    /private_dns_target/,
  )
  await assert.rejects(
    () => assertSafeComplianceUrl('https://rebind.example/policy', { lookup: async () => [{ address: '127.0.0.1', family: 4 }] }),
    /private_dns_target/,
  )
})

test('checkComplianceUpdates computes deterministic SHA-256 digests and detects policy text changes', async () => {
  const policy = { policyId: 'eu-ppwr-ern-registration', sourceUrl: 'https://official.example.eu/ppwr' }
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }]

  let bodyText = 'EU PPWR ERN registration mandatory from 2026-08-12'
  const fetcher = async () => new Response(bodyText, { status: 200, headers: { etag: '"v1"' } })

  const first = await checkComplianceUpdates([policy], {}, { lookup, fetcher, now: () => 1000 })
  assert.equal(first[0].status, 'initialized')
  assert.match(first[0].digest, /^[a-f0-9]{64}$/)

  const unchanged = await checkComplianceUpdates([policy], { [policy.policyId]: first[0].digest }, { lookup, fetcher, now: () => 2000 })
  assert.equal(unchanged[0].status, 'unchanged')

  bodyText = 'EU PPWR ERN updated guidance 2026-12'
  const changed = await checkComplianceUpdates([policy], { [policy.policyId]: first[0].digest }, { lookup, fetcher, now: () => 3000 })
  assert.equal(changed[0].status, 'changed')
})
