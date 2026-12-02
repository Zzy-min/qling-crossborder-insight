import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ANCHORED_PROMPT_VERSION, ANCHORED_SYSTEM_PROMPT, renderAnchoredSystemPrompt, createApiServer } from './app.mjs'
import { CATEGORY_PROFILE_IDS, CATEGORY_ASPECT_REGISTRY, DEFAULT_CATEGORY_PROFILE_ID, resolveCategoryProfile } from '../src/domain/evidence-contract.mjs'

test('v5 prompt renders the aspect enum from the category registry, not a hardcoded list', () => {
  for (const id of CATEGORY_PROFILE_IDS) {
    const prompt = renderAnchoredSystemPrompt(id)
    const profile = resolveCategoryProfile(id)
    for (const aspect of profile.aspects) {
      assert.ok(prompt.includes(aspect.id), `${id} prompt must list ${aspect.id}`)
    }
    assert.ok(prompt.includes(`Category Profile: ${id}`), `${id} must name its own profile`)
  }
})

test('a wig analysis never receives 3C aspect ids', () => {
  const wig = renderAnchoredSystemPrompt('xuchang-wigs')
  assert.ok(wig.includes('lace-melt'))
  assert.ok(!wig.includes('compatibility'), '3C aspects must not leak into the wig profile')
})

test('the default prompt is byte-identical to the legacy profile render', () => {
  assert.equal(ANCHORED_SYSTEM_PROMPT, renderAnchoredSystemPrompt(DEFAULT_CATEGORY_PROFILE_ID))
  assert.equal(ANCHORED_PROMPT_VERSION, 'qling-proxy-analysis/5')
})

test('an unknown category profile throws instead of silently falling back', () => {
  assert.throws(() => renderAnchoredSystemPrompt('not-a-real-profile'), /unknown_category_profile/)
})

test('every registry profile exposes at least one aspect and an other fallback', () => {
  for (const id of CATEGORY_PROFILE_IDS) {
    const aspects = CATEGORY_ASPECT_REGISTRY[id]
    assert.ok(Array.isArray(aspects) && aspects.length > 0, id)
    assert.ok(aspects.some((a) => a.id === 'other'), `${id} needs an other fallback`)
  }
})

test('prompt keeps the zero-fabrication and untrusted-data rules', () => {
  const prompt = renderAnchoredSystemPrompt('luohe-food')
  assert.match(prompt, /UNTRUSTED DATA/)
  assert.match(prompt, /Never calculate prices, tariffs, profit margins/)
  assert.match(prompt, /Do NOT output start or end indices/)
})