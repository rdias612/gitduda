import { expect } from '@open-wc/testing'
import { fingerprintCredential } from '../credential-fingerprint.ts'

describe('fingerprintCredential', () => {
  it('returns deterministic non-reversible fingerprints that never contain the plaintext secret', async () => {
    const secret = 'ghp_super_secret_token_value_12345'
    const fp1 = await fingerprintCredential('my-org', secret)
    const fp2 = await fingerprintCredential('my-org', secret)
    const fpOtherSecret = await fingerprintCredential('my-org', 'ghp_different_token_value_67890')
    const fpOtherNamespace = await fingerprintCredential('other-org', secret)

    expect(fp1).to.equal(fp2)
    expect(fp1).to.not.include(secret)
    expect(fp1).to.not.equal(fpOtherSecret)
    expect(fp1).to.not.equal(fpOtherNamespace)
  })
})
