import test from 'node:test';
import assert from 'node:assert/strict';

import { base32Decode, generateTotp, totpSecondsRemaining } from '../totp.js';

// RFC 6238 Appendix B (SHA1) — secret is ASCII "12345678901234567890".
const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

test('base32Decode decodes the RFC secret', () => {
    assert.equal(base32Decode(RFC_SECRET).toString('ascii'), '12345678901234567890');
});

test('generateTotp matches RFC 6238 SHA1 vectors (8 digits)', () => {
    assert.equal(generateTotp(RFC_SECRET, { now: 59 * 1000, digits: 8 }), '94287082');
    assert.equal(generateTotp(RFC_SECRET, { now: 1111111109 * 1000, digits: 8 }), '07081804');
    assert.equal(generateTotp(RFC_SECRET, { now: 1234567890 * 1000, digits: 8 }), '89005924');
    assert.equal(generateTotp(RFC_SECRET, { now: 20000000000 * 1000, digits: 8 }), '65353130');
});

test('generateTotp defaults to 6 digits and keeps leading zeros', () => {
    assert.equal(generateTotp(RFC_SECRET, { now: 1234567890 * 1000 }), '005924');
});

test('generateTotp tolerates spaces and lowercase in the secret', () => {
    const spaced = 'gezd gnbv gy3t qojq gezd gnbv gy3t qojq';
    assert.equal(generateTotp(spaced, { now: 59 * 1000 }), generateTotp(RFC_SECRET, { now: 59 * 1000 }));
});

test('base32Decode rejects invalid secrets', () => {
    assert.throws(() => base32Decode(''), /Empty/);
    assert.throws(() => base32Decode('ABC1'), /Invalid base32/);
});

test('totpSecondsRemaining counts down within the 30s window', () => {
    assert.equal(totpSecondsRemaining({ now: 0 }), 30);
    assert.equal(totpSecondsRemaining({ now: 29 * 1000 }), 1);
});
