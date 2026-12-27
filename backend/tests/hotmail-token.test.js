import test from 'node:test';
import assert from 'node:assert/strict';

import { extractTikTokCodeFromMessage, hasMailToken, openTokenMailbox, waitForTokenTikTokCode } from '../hotmail-token.js';

const mail = (id, subject, address = 'noreply@account.tiktok.com', bodyPreview = '') =>
    ({ id, subject, bodyPreview, receivedDateTime: '2026-12-27T02:57:03Z', from: { emailAddress: { address } } });

test('hasMailToken needs both refresh_token and client_id', () => {
    assert.equal(hasMailToken({ refresh_token: 'r', client_id: 'c' }), true);
    assert.equal(hasMailToken({ refresh_token: 'r', client_id: ' ' }), false);
    assert.equal(hasMailToken({}), false);
});

test('extractTikTokCodeFromMessage reads the code in any language, only from TikTok senders', () => {
    assert.equal(extractTikTokCodeFromMessage(mail('1', '740053 is your 6-digit code')), '740053');
    assert.equal(extractTikTokCodeFromMessage(mail('1', '012345 ist dein Bestätigungscode', 'register@account.tiktok.com')), '012345');
    assert.equal(extractTikTokCodeFromMessage(mail('1', 'TikTok code', 'noreply@account.tiktok.com', 'Your code is: 998877 .')), '998877');
    assert.equal(extractTikTokCodeFromMessage(mail('1', 'Security alert: New login detected')), null);
    assert.equal(extractTikTokCodeFromMessage(mail('1', '740053 is your code', 'x@faketiktok.com')), null);
    assert.equal(extractTikTokCodeFromMessage(mail('1', '740053 is your code', 'x@tiktok.com.evil.io')), null);
});

test('mailbox refreshes an expired access token, reports rotation, and finds only the new code', async () => {
    const rotated = [];
    let tokenCalls = 0;
    let reads = 0;
    const http = {
        post: async () => ({ status: 200, data: { access_token: `at${++tokenCalls}`, refresh_token: `rt${tokenCalls}` } }),
        get: async (_url, { headers }) => {
            reads += 1;
            if (headers.Authorization === 'Bearer at1' && reads > 1) return { status: 401, data: { error: { code: 'InvalidAuthenticationToken' } } };
            const old = mail('old', '111111 is your 6-digit code');
            return { status: 200, data: { value: reads < 4 ? [old] : [mail('new', '222222 is your 6-digit code'), old] } };
        }
    };
    const box = await openTokenMailbox({ refresh_token: 'rt0', client_id: 'c' }, { http, onTokenRotated: (t) => rotated.push(t) });
    const baseline = new Set((await box.listTikTokCodes()).map((m) => m.id));
    assert.equal(await waitForTokenTikTokCode(box, baseline, { intervalMs: 1, timeoutMs: 2000 }), '222222');
    assert.deepEqual(rotated, ['rt1', 'rt2']);
});

test('a refused token throws without leaking it', async () => {
    const http = { post: async () => ({ status: 400, data: { error: 'invalid_grant', error_description: 'AADSTS70000: expired\r\nTrace' } }) };
    await assert.rejects(openTokenMailbox({ refresh_token: 'SECRET-RT', client_id: 'c' }, { http }),
        (e) => /invalid_grant AADSTS70000: expired$/.test(e.message) && !e.message.includes('SECRET-RT'));
});
