import axios from 'axios';

// Reads a Hotmail/Outlook inbox with the account's OAuth2 refresh token + client id
// (profile.refresh_token / profile.client_id), directly through Microsoft Graph.
// No browser and no Outlook sign-in needed.

const TOKEN_URL = 'https://login.microsoftonline.com/consumers/oauth2/v2.0/token';
const GRAPH_SCOPE = 'https://graph.microsoft.com/.default offline_access';
const GRAPH_MESSAGES_URL = 'https://graph.microsoft.com/v1.0/me/messages';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function hasMailToken(profile) {
    return !!((profile?.refresh_token || '').trim() && (profile?.client_id || '').trim());
}

/** TikTok's 6-digit code from a Graph message ({ subject, from, bodyPreview }), or null. */
export function extractTikTokCodeFromMessage(message) {
    const sender = String(message?.from?.emailAddress?.address || '').toLowerCase();
    if (!/@(?:[\w-]+\.)*tiktok\.com$/.test(sender)) return null;
    // The code leads the subject in every language ("123456 is your 6-digit code", "123456 ist dein ...").
    const m = String(message.subject || '').match(/(?<!\d)(\d{6})(?!\d)/)
        || String(message.bodyPreview || '').match(/(?<!\d)(\d{6})(?!\d)/);
    return m ? m[1] : null;
}

/** Exchange the refresh token for an access token. Errors never contain the tokens. */
export async function refreshMailToken({ refreshToken, clientId }, http = axios) {
    const res = await http.post(TOKEN_URL, new URLSearchParams({
        client_id: clientId,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
        scope: GRAPH_SCOPE
    }).toString(), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 20000,
        validateStatus: () => true
    });
    if (!res.data?.access_token) {
        const detail = String(res.data?.error_description || '').split(/\r?\n/)[0].slice(0, 160);
        throw new Error(`Microsoft refused the mail token: ${res.data?.error || `HTTP ${res.status}`} ${detail}`.trim());
    }
    return { accessToken: res.data.access_token, refreshToken: res.data.refresh_token || refreshToken };
}

/**
 * Open the mailbox of a profile that has refresh_token + client_id. Throws when the token is refused.
 * Microsoft returns a new refresh token on every exchange; onTokenRotated(token) lets the caller store it.
 */
export async function openTokenMailbox(profile, { http = axios, onTokenRotated } = {}) {
    const clientId = profile.client_id.trim();
    let refreshToken = profile.refresh_token.trim();
    let accessToken = null;

    const authorize = async () => {
        const fresh = await refreshMailToken({ refreshToken, clientId }, http);
        accessToken = fresh.accessToken;
        if (fresh.refreshToken !== refreshToken) {
            refreshToken = fresh.refreshToken;
            onTokenRotated?.(refreshToken);
        }
    };

    const fetchMessages = () => http.get(GRAPH_MESSAGES_URL, {
        // All folders, so a code that landed in Junk is found too.
        params: { $top: 25, $orderby: 'receivedDateTime desc', $select: 'id,subject,from,bodyPreview,receivedDateTime' },
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: 20000,
        validateStatus: () => true
    });

    /** TikTok code mails, newest first: [{ id, code, receivedAt }] */
    const listTikTokCodes = async () => {
        let res = await fetchMessages();
        if (res.status === 401) {
            await authorize();
            res = await fetchMessages();
        }
        if (!Array.isArray(res.data?.value)) {
            throw new Error(`Cannot read the mailbox: ${res.data?.error?.code || `HTTP ${res.status}`}`);
        }
        return res.data.value
            .map((m) => ({ id: m.id, code: extractTikTokCodeFromMessage(m), receivedAt: Date.parse(m.receivedDateTime) }))
            .filter((m) => m.code);
    };

    await authorize();
    return { listTikTokCodes };
}

/** Poll until a TikTok code mail that is not in `baseline` (ids) nor in `triedCodes` arrives. */
export async function waitForTokenTikTokCode(mailbox, baseline, {
    timeoutMs = 150000, intervalMs = 5000, log = () => {}, shouldStop, triedCodes = new Set()
} = {}) {
    const start = Date.now();
    let lastError = null;
    while (Date.now() - start < timeoutMs) {
        if (shouldStop?.()) throw new Error('Login stopped by user');
        try {
            const fresh = (await mailbox.listTikTokCodes()).find((m) => !baseline.has(m.id) && !triedCodes.has(m.code));
            lastError = null;
            if (fresh) return fresh.code;
            log(`Mail token: no new TikTok code yet (${Math.round((Date.now() - start) / 1000)}s)...`);
        } catch (err) {
            lastError = err;
            log(`Mail token: read failed, retrying (${err.message})`);
        }
        await sleep(intervalMs);
    }
    throw new Error(`Timed out waiting for the TikTok code (mail token)${lastError ? `: ${lastError.message}` : ''}`);
}
