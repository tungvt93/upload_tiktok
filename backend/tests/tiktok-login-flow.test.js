import test from 'node:test';
import assert from 'node:assert/strict';

import { extractMicrosoftCode, extractTikTokCodeFromRow, splitMailbox } from '../tiktok-login-flow.js';

test('extractMicrosoftCode reads the single-use code from the mail body', () => {
    const body = 'Hi x@fviainboxes.com,\r\n\r\nWe received your request for a single-use code to use with your Microsoft account.\r\n\r\nYour single-use code is: 147692\r\n\r\nOnly enter this code...';
    assert.equal(extractMicrosoftCode(body), '147692');
    assert.equal(extractMicrosoftCode('Security code: 004211'), '004211');
    assert.equal(extractMicrosoftCode('no code here'), null);
});

test('extractMicrosoftCode handles the HTML sign-in code mail (ignores #707070 colors)', () => {
    const html = JSON.stringify('<html><head><style>.link{color:#2672ec}</style></head><body><table>'
        + '<tr><td style="font-size:17px; color:#707070;">Microsoft account</td></tr>'
        + '<tr><td>Your sign-in code is: <span style="color:#2a2a2a;">063556</span></td></tr>'
        + '</table></body></html>');
    assert.equal(extractMicrosoftCode(html), '063556');
});

test('extractTikTokCodeFromRow reads the code from an Outlook row label', () => {
    const row = "Unread TikTok 740053 is your 6-digit code 10:26 PM Don't share this code with anyone, use it to verify that this is your account. TikTok 6-digit code Hi 6.agondim_keila, Your 6-digit code is: 740053 U";
    assert.equal(extractTikTokCodeFromRow(row), '740053');
    assert.equal(extractTikTokCodeFromRow('TikTok 022365 is your verification code 7/29/2026 Change your password'), '022365');
});

test('extractTikTokCodeFromRow ignores non-TikTok rows', () => {
    assert.equal(extractTikTokCodeFromRow('Microsoft Updates to our terms of use 8/22/2026 code is 123456'), null);
});

test('splitMailbox splits a recovery address for the fviainboxes API', () => {
    assert.deepEqual(splitMailbox('abc.def@FviaInboxes.com'), { username: 'abc.def', domain: 'fviainboxes.com' });
    assert.equal(splitMailbox('not-an-email'), null);
});
