// Deterministic PRNG for the seeded chaos monkeys. Every random choice in the
// swarm comes from here (never Math.random) so a fixed seed reproduces the
// exact same action log across runs.

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Pick an element deterministically from a non-empty array. */
export function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]
}

/** Convert a short hex-ish revision string to a deterministic 32-bit seed. */
export function seedFromRevision(revision: string): number {
  const hex = revision.replace(/[^0-9a-fA-F]/g, '')
  if (/^[0-9a-fA-F]{1,8}$/.test(hex) && hex.length > 0) {
    const value = Number.parseInt(hex, 16)
    if (Number.isFinite(value)) return value >>> 0
  }
  // Fallback: cheap stable string hash.
  let hash = 2166136261
  for (let i = 0; i < revision.length; i += 1) {
    hash ^= revision.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}
