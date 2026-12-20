import crypto from 'crypto';

// TOTP (RFC 6238) generator for TikTok 2FA secrets — the same code 2fa.live shows.
// The secret is base32 (spaces / dashes / lowercase are tolerated).

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(input) {
    const clean = String(input || '').toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
    if (!clean) throw new Error('Empty 2FA secret');
    let bits = 0;
    let value = 0;
    const out = [];
    for (const ch of clean) {
        const idx = BASE32_ALPHABET.indexOf(ch);
        if (idx === -1) throw new Error(`Invalid base32 character in 2FA secret: "${ch}"`);
        value = (value << 5) | idx;
        bits += 5;
        if (bits >= 8) {
            out.push((value >>> (bits - 8)) & 0xff);
            bits -= 8;
        }
    }
    return Buffer.from(out);
}

export function hotp(key, counter, digits = 6, algorithm = 'sha1') {
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64BE(BigInt(counter));
    const hmac = crypto.createHmac(algorithm, key).update(buf).digest();
    const offset = hmac[hmac.length - 1] & 0x0f;
    const code = ((hmac[offset] & 0x7f) << 24)
        | (hmac[offset + 1] << 16)
        | (hmac[offset + 2] << 8)
        | hmac[offset + 3];
    return String(code % 10 ** digits).padStart(digits, '0');
}

export function generateTotp(secret, { now = Date.now(), step = 30, digits = 6 } = {}) {
    const key = base32Decode(secret);
    return hotp(key, Math.floor(now / 1000 / step), digits);
}

// Seconds left before the current code rotates.
export function totpSecondsRemaining({ now = Date.now(), step = 30 } = {}) {
    return step - (Math.floor(now / 1000) % step);
}
