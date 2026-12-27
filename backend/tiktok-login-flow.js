import axios from 'axios';
import { generateTotp, totpSecondsRemaining } from './totp.js';
import { hasMailToken, openTokenMailbox, waitForTokenTikTokCode } from './hotmail-token.js';

// TikTok login with id/password, then either:
//   - 2FA (authenticator) screen  -> TOTP generated from profile.two_fa
//   - "Verify it's really you"    -> Email option; the code is read from the profile's
//                                    Hotmail/Outlook inbox: through Microsoft Graph when the
//                                    profile has refresh_token + client_id (hotmail-token.js),
//                                    otherwise in the browser. Outlook itself is signed in with
//                                    a single-use code sent to the recovery mail
//                                    (profile.recovery_email), read from fviainboxes.com.
// Selectors were taken from the live pages (Dec 2026).

export const TIKTOK_STUDIO_URL = 'https://www.tiktok.com/tiktokstudio';
// Email/username + password form; after login TikTok returns to TikTok Studio.
const TIKTOK_EMAIL_LOGIN_URL = 'https://www.tiktok.com/login/phone-or-email/email?redirect_url=' + encodeURIComponent(TIKTOK_STUDIO_URL);
const OUTLOOK_LOGIN_URL = 'https://login.live.com/login.srf?wa=wsignin1.0&wreply=https%3A%2F%2Foutlook.live.com%2Fowa%2F&id=292841';
const OUTLOOK_INBOX_URL = 'https://outlook.live.com/mail/0/';
const FVIA_BASE_URL = 'https://fviainboxes.com';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const isVisible = (locator) => locator.first().isVisible().catch(() => false);

async function firstVisible(page, selectors) {
    for (const sel of selectors) {
        const loc = page.locator(sel).first();
        if (await loc.isVisible().catch(() => false)) return loc;
    }
    return null;
}

async function typeInto(page, locator, text) {
    await locator.click();
    await locator.fill('');
    await page.keyboard.type(String(text), { delay: 70 + Math.floor(Math.random() * 40) });
}

function stopGuard(shouldStop) {
    if (typeof shouldStop === 'function' && shouldStop()) throw new Error('Login stopped by user');
}

// ---------------------------------------------------------------------------
// Pure helpers (unit-tested)
// ---------------------------------------------------------------------------

/** Turn a fviainboxes message payload (JSON string, plain text or HTML) into plain text. */
export function mailToText(raw) {
    let s = String(raw || '').trim();
    if (s.startsWith('"')) {
        try { s = JSON.parse(s); } catch { /* keep as is */ }
    }
    return s
        .replace(/<(style|head|script)[\s\S]*?<\/\1>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Extract the 6-digit code from a Microsoft code mail. Seen formats:
 *   "Your single-use code is: 147692" (plain text) and
 *   "Your sign-in code is: 063556" (HTML, with colors like #707070 in the markup).
 */
export function extractMicrosoftCode(raw) {
    const s = mailToText(raw);
    const m = s.match(/code(?: is)?:?\s*(\d{6})\b/i) || s.match(/(?<![#\w])(\d{6})(?!\w)/);
    return m ? m[1] : null;
}

/** Extract the TikTok code from an Outlook message-list row label ("740053 is your 6-digit code ..."). */
export function extractTikTokCodeFromRow(label) {
    const s = String(label || '');
    if (!/tiktok/i.test(s)) return null;
    const m = s.match(/\b(\d{6})\s+is your/i) || s.match(/code is:?\s*(\d{6})/i) || s.match(/verification code[^\d]{0,20}(\d{6})/i);
    return m ? m[1] : null;
}

/** Split "user@domain" into the fviainboxes username/domain query. */
export function splitMailbox(address) {
    const at = String(address || '').trim().lastIndexOf('@');
    if (at <= 0) return null;
    return { username: address.trim().slice(0, at), domain: address.trim().slice(at + 1).toLowerCase() };
}

// ---------------------------------------------------------------------------
// fviainboxes.com (recovery mailbox) — plain JSON API, no browser needed
// ---------------------------------------------------------------------------

export async function listFviaMessages(recoveryEmail) {
    const box = splitMailbox(recoveryEmail);
    if (!box) throw new Error(`Invalid recovery email: ${recoveryEmail}`);
    const res = await axios.get(`${FVIA_BASE_URL}/messages`, {
        params: { username: box.username, domain: box.domain },
        timeout: 20000
    });
    return Array.isArray(res.data?.result) ? res.data.result : [];
}

async function readFviaMessage(recoveryEmail, id) {
    const box = splitMailbox(recoveryEmail);
    const res = await axios.get(`${FVIA_BASE_URL}/message`, {
        params: { username: box.username, domain: box.domain, id },
        timeout: 20000,
        responseType: 'text',
        transformResponse: (d) => d
    });
    return String(res.data || '');
}

/** Wait for a new Microsoft code mail (id not in `ignoreIds`) and return its code. */
export async function waitForMicrosoftCode(recoveryEmail, { ignoreIds = new Set(), timeoutMs = 120000, log = () => {}, shouldStop } = {}) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        stopGuard(shouldStop);
        try {
            const msgs = await listFviaMessages(recoveryEmail);
            const fresh = msgs
                .filter((m) => !ignoreIds.has(m.id) && /microsoft/i.test(`${m.from} ${m.subject}`))
                .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
            for (const m of fresh) {
                const code = extractMicrosoftCode(await readFviaMessage(recoveryEmail, m.id));
                if (code) return code;
            }
        } catch (err) {
            log(`fviainboxes: ${err.message}`);
        }
        await sleep(5000);
    }
    throw new Error('Timed out waiting for the Microsoft code on the recovery mail');
}

// ---------------------------------------------------------------------------
// Outlook / Hotmail
// ---------------------------------------------------------------------------

const isOutlookInbox = (url) => /outlook\.(live|office)\.com\/mail/.test(url);

/** Dismiss interstitials Microsoft shows after sign-in (passkey, security info, "Stay signed in?"...). */
async function handleMicrosoftInterstitials(page, log) {
    const title = await page.title().catch(() => '');
    // "Stay signed in?" — Yes keeps the mailbox signed in for the next logins of this profile.
    if (/stay signed in/i.test(title) || await isVisible(page.locator('text=Stay signed in?'))) {
        const yes = await firstVisible(page, ['button:has-text("Yes")', '#idSIButton9', 'input[type="submit"][value="Yes"]']);
        if (yes) { await yes.click(); log('Outlook: "Stay signed in?" -> Yes'); return true; }
    }
    // "We're updating our terms" — only goes on with Next.
    if (/updating our terms/i.test(title) || await isVisible(page.locator('text=/updating our terms/i'))) {
        const next = await firstVisible(page, [
            'button:has-text("Next")', 'input[type="submit"][value="Next"]', '#iNext', '#idSIButton9',
            'button[type="submit"]', 'input[type="submit"]'
        ]);
        if (next) { await next.click(); log('Outlook: "We\'re updating our terms" -> Next'); return true; }
    }
    const skip = await firstVisible(page, [
        'button:has-text("Skip for now")', 'a:has-text("Skip for now")',
        'button:has-text("Not now")', 'button:has-text("No thanks")',
        'button:has-text("Maybe later")', 'a:has-text("Maybe later")',
        '#iCancel', '#iShowSkip', 'button:has-text("Cancel")',
        'button:has-text("Got it")', 'button:has-text("Continue")', 'button:has-text("OK")'
    ]);
    if (skip) {
        const label = (await skip.innerText().catch(() => '')).trim();
        await skip.click();
        log(`Outlook: dismissed prompt "${label}"`);
        return true;
    }
    return false;
}

/**
 * Sign in to Outlook in `page`. Uses the recovery-mail single-use code when the
 * profile has recovery_email, otherwise the mail password (pass_email).
 */
export async function loginOutlook(page, profile, { log = () => {}, shouldStop } = {}) {
    const email = (profile.email || '').trim();
    const recoveryEmail = (profile.recovery_email || '').trim();
    const mailPassword = (profile.pass_email || '').trim();
    if (!email) throw new Error('Profile has no email (Hotmail) set');

    await page.goto(OUTLOOK_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(4000);

    let codeRequested = false;
    let triedOtherWays = false;
    let codeAttempts = 0;
    let lastUnknown = '';
    const start = Date.now();
    while (Date.now() - start < 4 * 60 * 1000) {
        stopGuard(shouldStop);
        const url = page.url();
        if (isOutlookInbox(url)) {
            log('Outlook: signed in, inbox open');
            return;
        }

        // Wrong / expired code: start the sign-in again (a new code is requested).
        if (codeRequested && await isVisible(page.locator('text=/code is incorrect|code has expired|code didn.t work/i'))) {
            codeAttempts += 1;
            if (codeAttempts >= 3) throw new Error('Outlook rejected the recovery-mail code 3 times');
            log('Outlook: code rejected, requesting a new one...');
            codeRequested = false;
            await page.goto(OUTLOOK_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => null);
            await page.waitForTimeout(4000);
            continue;
        }

        // 1. Email entry
        const emailInput = await firstVisible(page, ['#usernameEntry', 'input[name="loginfmt"]', 'input[type="email"]']);
        if (emailInput) {
            await typeInto(page, emailInput, email);
            const next = await firstVisible(page, ['button:has-text("Next")', '#idSIButton9', 'input[type="submit"]']);
            if (next) await next.click(); else await page.keyboard.press('Enter');
            log('Outlook: email entered');
            await page.waitForTimeout(5000);
            continue;
        }

        // 2. "Verify your email" — confirm the recovery mail, send the code
        const proofInput = await firstVisible(page, ['#proof-confirmation-email-input', 'input[id*="proof" i]']);
        if (proofInput && !codeRequested) {
            if (recoveryEmail) {
                const before = new Set((await listFviaMessages(recoveryEmail).catch(() => [])).map((m) => m.id));
                await typeInto(page, proofInput, recoveryEmail);
                const send = await firstVisible(page, ['button:has-text("Send code")', 'input[type="submit"]']);
                if (send) await send.click(); else await page.keyboard.press('Enter');
                codeRequested = true;
                log('Outlook: code requested to the recovery mail, waiting for it on fviainboxes...');
                const code = await waitForMicrosoftCode(recoveryEmail, { ignoreIds: before, log, shouldStop });
                log('Outlook: code received from the recovery mail');
                await page.locator('#codeEntry-0, input[aria-label*="code" i], input[name="otc"]').first()
                    .waitFor({ state: 'visible', timeout: 20000 }).catch(() => null);
                await enterMicrosoftCode(page, code);
                await page.waitForTimeout(6000);
                continue;
            }
            if (mailPassword) {
                const usePw = await firstVisible(page, ['text=Use your password', 'span:has-text("Use your password")']);
                if (usePw) { await usePw.click(); await page.waitForTimeout(3000); continue; }
            }
            throw new Error('Outlook asks for the recovery mail but the profile has no recovery_email');
        }

        // 3. Code entry screen reached some other way (e.g. "Already received a code?")
        if (!codeRequested && await isVisible(page.locator('#codeEntry-0'))) {
            if (!recoveryEmail) throw new Error('Outlook asks for a code but the profile has no recovery_email');
            log('Outlook: code screen shown, waiting for the code on fviainboxes...');
            codeRequested = true;
            const code = await waitForMicrosoftCode(recoveryEmail, { log, shouldStop, timeoutMs: 90000 });
            await enterMicrosoftCode(page, code);
            await page.waitForTimeout(6000);
            continue;
        }

        // 4a. Sign-in options list ("Verify your identity" / "Other ways to sign in"):
        // pick the email-code option so the code goes to the recovery mail.
        if (recoveryEmail && !codeRequested) {
            const emailOption = await firstVisible(page, [
                'text=/^(Send a code to|Email code to|Email)\\s+\\S+@\\S+/i',
                '[role="button"]:has-text("@"):has-text("Email")',
                '[role="button"]:has-text("@"):has-text("code")',
                'div[data-testid="tile"]:has-text("@")',
            ]);
            if (emailOption) {
                await emailOption.click();
                log('Outlook: chose "send a code to email" instead of the password');
                await page.waitForTimeout(4000);
                continue;
            }
        }

        // 4. Password screen
        const pw = await firstVisible(page, ['#passwordEntry', 'input[name="passwd"]', 'input[type="password"]']);
        if (pw && recoveryEmail && !codeRequested && !triedOtherWays) {
            // Prefer the recovery-mail code over the password: open the other sign-in options.
            triedOtherWays = true;
            const otherWays = await firstVisible(page, [
                'text=/Other ways to sign in/i',
                'text=/Sign in another way/i',
                'text=/Use a different verification option/i',
                'text=/Use your code/i',
                '#idA_PWD_SwitchToCredPicker',
            ]);
            if (otherWays) {
                await otherWays.click();
                log('Outlook: password screen -> "Other ways to sign in" (use the recovery mail)');
                await page.waitForTimeout(4000);
                continue;
            }
            log('Outlook: no "Other ways to sign in" link on the password screen, using the password');
        }
        if (pw) {
            if (!mailPassword) throw new Error('Outlook asks for the mail password but the profile has none');
            await typeInto(page, pw, mailPassword);
            const next = await firstVisible(page, ['button:has-text("Next")', 'button:has-text("Sign in")', '#idSIButton9', 'input[type="submit"]']);
            if (next) await next.click(); else await page.keyboard.press('Enter');
            log('Outlook: password entered');
            await page.waitForTimeout(6000);
            continue;
        }

        // 5. Post sign-in prompts
        if (await handleMicrosoftInterstitials(page, log)) {
            await page.waitForTimeout(4000);
            continue;
        }

        const unknownKey = `${await page.title().catch(() => '')} | ${url.split('?')[0]}`;
        if (unknownKey !== lastUnknown) {
            lastUnknown = unknownKey;
            log(`Outlook: waiting on "${unknownKey}"`);
        }

        // Signed in but parked on a non-inbox page (account.microsoft.com, etc.)
        if (!/login\.(live|microsoftonline)\.com|account\.live\.com/.test(url) && Date.now() - start > 30000) {
            await page.goto(OUTLOOK_INBOX_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => null);
        }
        await page.waitForTimeout(3000);
    }
    throw new Error(`Outlook sign-in did not finish (last URL ${page.url()})`);
}

async function enterMicrosoftCode(page, code) {
    const first = page.locator('#codeEntry-0, input[aria-label*="code" i], input[name="otc"]').first();
    await first.click();
    await page.keyboard.type(code, { delay: 110 });
    // The 6-box form auto-submits; a single-field form needs a click.
    await page.waitForTimeout(1500);
    const submit = await firstVisible(page, ['button:has-text("Next")', 'button:has-text("Verify")', 'button:has-text("Sign in")', '#idSIButton9']);
    if (submit && await submit.isEnabled().catch(() => false)) await submit.click().catch(() => {});
}

/** Rows of the open Outlook folder that carry a TikTok code: [{ id, code }] (newest first). */
async function readOutlookTikTokRows(page) {
    const rows = await page.evaluate(() =>
        [...document.querySelectorAll('[role="option"]')].map((el) => ({
            id: el.id || el.getAttribute('data-convid') || '',
            label: el.getAttribute('aria-label') || el.innerText || ''
        }))
    ).catch(() => []);
    return rows
        .map((r) => ({ id: r.id || r.label.slice(0, 80), code: extractTikTokCodeFromRow(r.label) }))
        .filter((r) => r.code);
}

async function waitForMailList(page) {
    await page.locator('[role="option"]').first().waitFor({ state: 'attached', timeout: 45000 }).catch(() => null);
    await page.waitForTimeout(1500);
}

/** Ids of the TikTok code mails already in the inbox (Focused + Other) — older codes to ignore. */
export async function snapshotOutlookTikTokRows(page) {
    const ids = new Set();
    await waitForMailList(page);
    for (const r of await readOutlookTikTokRows(page)) ids.add(r.id);
    const other = page.locator('button[role="tab"]:has-text("Other"), button:text-is("Other")').first();
    if (await other.isVisible().catch(() => false)) {
        await other.click().catch(() => {});
        await page.waitForTimeout(2500);
        for (const r of await readOutlookTikTokRows(page)) ids.add(r.id);
        const focused = page.locator('button[role="tab"]:has-text("Focused"), button:text-is("Focused")').first();
        await focused.click().catch(() => {});
        await page.waitForTimeout(1500);
    }
    return ids;
}

/** Poll the inbox (Focused, then Other) for a TikTok code mail not in `baseline`. */
export async function waitForNewOutlookTikTokCode(page, baseline, { timeoutMs = 150000, log = () => {}, shouldStop, triedCodes = new Set() } = {}) {
    const start = Date.now();
    let round = 0;
    while (Date.now() - start < timeoutMs) {
        stopGuard(shouldStop);
        if (round > 0) {
            await page.goto(OUTLOOK_INBOX_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => null);
        }
        await waitForMailList(page);
        const tabs = ['Focused', 'Other'];
        for (const tab of tabs) {
            const btn = page.locator(`button[role="tab"]:has-text("${tab}"), button:text-is("${tab}")`).first();
            if (tab !== 'Focused' || round > 0) {
                if (await btn.isVisible().catch(() => false)) {
                    await btn.click().catch(() => {});
                    await page.waitForTimeout(2500);
                } else if (tab === 'Other') {
                    continue;
                }
            }
            const fresh = (await readOutlookTikTokRows(page)).find((r) => !baseline.has(r.id) && !triedCodes.has(r.code));
            if (fresh) return fresh.code;
        }
        round += 1;
        log(`Outlook: no new TikTok code yet (${Math.round((Date.now() - start) / 1000)}s)...`);
        await page.waitForTimeout(8000);
    }
    throw new Error('Timed out waiting for the TikTok code in Outlook');
}

// ---------------------------------------------------------------------------
// TikTok
// ---------------------------------------------------------------------------

const onLoginUrl = (url) => /tiktok\.com\/(login|passport)/.test(url);

/** Open TikTok Studio and walk to the "email or username" form; returns false if already logged in. */
async function openEmailLoginForm(page, log) {
    await page.goto(TIKTOK_STUDIO_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(5000);
    if (!onLoginUrl(page.url())) return false;

    const channel = page.locator('[data-e2e="channel-item"]:has-text("Use phone / email / username")').first();
    await channel.waitFor({ state: 'visible', timeout: 30000 });
    await channel.click();
    log('TikTok: clicked "Use phone / email / username"');
    await page.waitForTimeout(2500);

    // The form is sometimes already shown, or the link is not an <a>; when it never shows,
    // open the email/username form directly.
    const userInput = page.locator('input[name="username"]').first();
    if (await userInput.isVisible().catch(() => false)) return true;
    const emailLink = page.locator('a:has-text("Log in with email or username")')
        .or(page.getByText(/Log in with email or username/i)).first();
    const shown = await emailLink.waitFor({ state: 'visible', timeout: 20000 }).then(() => true, () => false);
    if (shown) {
        await emailLink.click();
        log('TikTok: clicked "Log in with email or username"');
    } else {
        log('TikTok: "Log in with email or username" not shown, opening the email login page directly');
        await page.goto(TIKTOK_EMAIL_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    }
    await page.waitForTimeout(2500);
    return true;
}

async function submitTikTokCredentials(page, username, password, log) {
    const userInput = page.locator('input[name="username"]').first();
    await userInput.waitFor({ state: 'visible', timeout: 20000 });
    await typeInto(page, userInput, username);
    await typeInto(page, page.locator('input[type="password"]').first(), password);
    await page.waitForTimeout(700);
    const btn = page.locator('button[data-e2e="login-button"]').first();
    await btn.waitFor({ state: 'visible', timeout: 10000 });
    await btn.click();
    log('TikTok: id/password submitted');
}

const TIKTOK_ERROR_PATTERNS = [
    /incorrect account or password/i, /account or password incorrect/i, /incorrect password/i,
    /maximum number of attempts/i, /too many attempts/i, /try again later/i,
    /account (?:doesn.t|does not) exist/i, /account (?:was|has been) (?:banned|suspended)/i
];

/** Classify the page after submitting credentials. */
async function detectTikTokState(page) {
    const url = page.url();
    if (/tiktok\.com\/login\/2sv\/totp/.test(url)) return { state: 'totp' };
    if (!onLoginUrl(url)) return { state: 'logged_in' };

    const idv = page.locator('#idv-modal-container, #idv-web-root').first();
    if (await idv.isVisible().catch(() => false)) {
        if (await isVisible(idv.locator('input[placeholder*="code" i]'))) return { state: 'email_code' };
        if (await isVisible(idv.getByText('Email', { exact: true }))) return { state: 'email_verify' };
        return { state: 'idv_other' };
    }
    // Authenticator screen variants without the /2sv/totp URL
    const bodyText = await page.evaluate(() => (document.body?.innerText || '').slice(0, 4000)).catch(() => '');
    if (/2-step verification/i.test(bodyText) && /authenticator/i.test(bodyText)) return { state: 'totp' };

    const captcha = page.locator('#captcha-verify-container-main-page, [id*="captcha-verify" i], [class*="captcha_verify" i], [class*="captcha-verify" i]').first();
    if (await captcha.isVisible().catch(() => false)) return { state: 'captcha' };

    for (const re of TIKTOK_ERROR_PATTERNS) {
        const m = bodyText.match(re);
        if (m) return { state: 'error', message: m[0] };
    }
    return { state: 'pending' };
}

async function submitTotpCode(page, secret, log, previousCode) {
    // Avoid typing a code that rotates mid-entry, and never resend the one TikTok just rejected.
    if (totpSecondsRemaining() < 6) await page.waitForTimeout((totpSecondsRemaining() + 1) * 1000);
    let code = generateTotp(secret);
    if (code === previousCode) {
        await page.waitForTimeout((totpSecondsRemaining() + 1) * 1000);
        code = generateTotp(secret);
    }
    const input = page.locator('input[placeholder*="6-digit" i], input[placeholder*="code" i]').first();
    await input.waitFor({ state: 'visible', timeout: 15000 });
    await typeInto(page, input, code);
    await page.waitForTimeout(600);
    const next = await firstVisible(page, ['button:has-text("Next")', 'button:has-text("Verify")', 'button:has-text("Confirm")', 'button[type="submit"]']);
    if (next) await next.click(); else await page.keyboard.press('Enter');
    log('TikTok: 2FA code submitted');
    return code;
}

async function submitIdvCode(page, code, log) {
    const idv = page.locator('#idv-modal-container, #idv-web-root').first();
    const input = idv.locator('input[placeholder*="code" i]').first();
    await input.waitFor({ state: 'visible', timeout: 15000 });
    await typeInto(page, input, code);
    await page.waitForTimeout(700);
    const next = idv.locator('button:has-text("Next"), button:has-text("Verify"), button:has-text("Submit")').first();
    if (await next.isVisible().catch(() => false)) await next.click();
    else await page.keyboard.press('Enter');
    log('TikTok: email code submitted');
}

/**
 * Full login. `context` is the profile's browser context (a second tab is opened for Outlook).
 * Returns 'already_logged_in' | 'complete'. Throws on failure.
 * `onStep(step)` reports progress for the session stats.
 * `onMailTokenRotated(token)` receives the new Hotmail refresh token to store.
 */
export async function loginTikTokAccount({ context, page, profile, log = () => {}, shouldStop, onStep = () => {}, onMailTokenRotated }) {
    const username = (profile.account_id || '').trim() || (profile.email || '').trim();
    const password = profile.pass || '';
    if (!username || !password) throw new Error('Profile has no TikTok id (account_id) / password');

    onStep('tiktok_login_page');
    const needsLogin = await openEmailLoginForm(page, log);
    if (!needsLogin) {
        log(`TikTok: already logged in (${page.url()})`);
        return 'already_logged_in';
    }

    onStep('entering_credentials');
    const loginStartedAt = Date.now();
    await submitTikTokCredentials(page, username, password, log);
    onStep('submitted_credentials');

    let tokenMailbox = null;
    let useMailToken = hasMailToken(profile);
    // On the "Verify it's really you" screen: make TikTok mail a code. Returns false when the
    // code screen was already open and no new code could be requested (one is already on its way).
    const requestEmailCode = async (state) => {
        const idv = page.locator('#idv-modal-container, #idv-web-root').first();
        if (state === 'email_verify') {
            await page.bringToFront().catch(() => {});
            await idv.getByText('Email', { exact: true }).first().click();
            log('TikTok: chose Email verification — code sent');
            return true;
        }
        const resend = page.locator('#idv-modal-container button:has-text("Resend code")').first();
        if (!await resend.isEnabled().catch(() => false)) return false;
        const clicked = await resend.click().then(() => true, () => false);
        if (clicked) log('TikTok: clicked "Resend code"');
        return clicked;
    };

    const triedEmailCodes = new Set();
    let lastTotp = null;
    let totpAttempts = 0;
    let emailAttempts = 0;
    let captchaLogged = false;
    const start = Date.now();

    while (Date.now() - start < 8 * 60 * 1000) {
        stopGuard(shouldStop);
        await page.waitForTimeout(2500);
        const { state, message } = await detectTikTokState(page);

        if (state === 'logged_in') {
            // Wait for the redirect to settle, then confirm we are not bounced back to login.
            await page.waitForTimeout(3000);
            if (!onLoginUrl(page.url())) {
                log(`TikTok: logged in (${page.url()})`);
                return 'complete';
            }
            continue;
        }

        if (state === 'error') throw new Error(`TikTok rejected the login: ${message}`);

        if (state === 'captcha') {
            if (!captchaLogged) { log('TikTok: captcha shown — waiting for it to be solved manually...'); captchaLogged = true; }
            onStep('waiting_captcha');
            continue;
        }

        if (state === 'totp') {
            const secret = (profile.two_fa || '').trim();
            if (!secret) {
                onStep('awaiting_manual_2fa');
                if (totpAttempts === 0) log('TikTok: 2FA required but the profile has no 2FA key — waiting for manual entry...');
                totpAttempts = 1;
                continue;
            }
            if (totpAttempts >= 3) throw new Error('TikTok rejected the 2FA code 3 times (check the 2FA key)');
            onStep('entering_2fa');
            lastTotp = await submitTotpCode(page, secret, log, lastTotp);
            totpAttempts += 1;
            await page.waitForTimeout(6000);
            continue;
        }

        if (state === 'email_verify' || state === 'email_code') {
            if (emailAttempts >= 3) throw new Error('Email verification failed 3 times');
            emailAttempts += 1;
            onStep('retrieving_code');

            if (useMailToken) {
                let known = null;
                try {
                    tokenMailbox = tokenMailbox || await openTokenMailbox(profile, { onTokenRotated: onMailTokenRotated });
                    known = await tokenMailbox.listTikTokCodes();
                    log('Mail token: mailbox open (no Outlook sign-in needed)');
                } catch (err) {
                    useMailToken = false;
                    log(`Mail token: ${err.message} — signing in to Outlook instead`);
                }
                if (known) {
                    const requested = await requestEmailCode(state);
                    // Without a new request the code may already be in the mailbox: only ignore older logins' codes.
                    const old = requested ? known : known.filter((m) => m.receivedAt < loginStartedAt);
                    onStep('code_sent');
                    const code = await waitForTokenTikTokCode(tokenMailbox, new Set(old.map((m) => m.id)), { log, shouldStop, triedCodes: triedEmailCodes });
                    triedEmailCodes.add(code);
                    log('Mail token: TikTok code received');
                    await submitIdvCode(page, code, log);
                    onStep('code_submitted');
                    await page.waitForTimeout(6000);
                    continue;
                }
            }

            const mailPage = await context.newPage();
            try {
                await loginOutlook(mailPage, profile, { log, shouldStop });
                const baseline = await snapshotOutlookTikTokRows(mailPage);
                await requestEmailCode(state);
                onStep('code_sent');
                await mailPage.bringToFront().catch(() => {});
                const code = await waitForNewOutlookTikTokCode(mailPage, baseline, { log, shouldStop, triedCodes: triedEmailCodes });
                triedEmailCodes.add(code);
                log('TikTok: code found in Outlook');
                await page.bringToFront().catch(() => {});
                await submitIdvCode(page, code, log);
                onStep('code_submitted');
            } finally {
                await mailPage.close().catch(() => {});
            }
            await page.waitForTimeout(6000);
            continue;
        }

        if (state === 'idv_other') {
            onStep('awaiting_manual_verification');
            continue;
        }
        // 'pending': still submitting / redirecting
    }
    throw new Error(`Login did not complete in time (last URL ${page.url()})`);
}
