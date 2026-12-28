/**
 * Produce a non-reversible fingerprint for a credential/token paired with a
 * namespace (e.g. account id, provider id, or organization) so in-memory caches
 * can deduplicate or detect token rotation without retaining plaintext secrets.
 */
export async function fingerprintCredential(namespace: string, secret: string): Promise<string> {
  const input = `${namespace}\0${secret}`
  const subtle = globalThis.crypto?.subtle
  if (subtle) {
    const bytes = new TextEncoder().encode(input)
    const digest = await subtle.digest('SHA-256', bytes)
    const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
    return `sha256:${namespace}:${hash}`
  }

  // Fallback for non-secure contexts without Web Crypto: two independent
  // 64-bit mixing passes so raw token characters are never retained.
  let h1 = 0xcbf29ce484222325n
  let h2 = 0x84222325cbf29ce4n
  const mask = 0xffffffffffffffffn
  for (let i = 0; i < input.length; i++) {
    const code = BigInt(input.charCodeAt(i))
    h1 = ((h1 ^ code) * 0x100000001b3n) & mask
    h2 = ((h2 ^ (code + BigInt(i))) * 0x100000001b3n) & mask
  }
  return `fnv1a:${namespace}:${h1.toString(16).padStart(16, '0')}${h2.toString(16).padStart(16, '0')}`
}
