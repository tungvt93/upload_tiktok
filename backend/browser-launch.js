// Shared Chrome launch options for every launchPersistentContext() call.
//
// Playwright silently appends ~30 command-line switches to every Chrome launch
// (see node_modules/playwright-core/lib/server/chromium/chromiumSwitches.js).
// A handful of them change browser behaviour in ways a real, hand-opened Chrome
// never has. We strip those via `ignoreDefaultArgs`, but only the ones that are
// safe to drop — the rest are kept on purpose because removing them can surface
// native dialogs that block automation.

// Dropped: a real user's Chrome never runs with these.
export const STEALTH_IGNORE_DEFAULT_ARGS = Object.freeze([
    '--disable-back-forward-cache',              // changes navigation caching; observable via pageshow.persisted
    '--metrics-recording-only',                  // non-default metrics config
    '--disable-client-side-phishing-detection',  // real Chrome always has this on
    '--disable-ipc-flooding-protection',         // allows bot-like burst input
    '--force-color-profile=srgb',                // overrides the real monitor profile (canvas/colour fingerprint)
    '--disable-sync'                             // real Chrome leaves this at default
]);
// `--no-sandbox` is also dropped, but via `chromiumSandbox: true` (the official
// option) instead of the ignore list.

// Kept on purpose — dropping these risks a native popup blocking automation:
//   --use-mock-keychain / --password-store=basic  → macOS keychain prompt on every launch
//   --disable-hang-monitor                        → "page unresponsive" dialog when a proxy stalls
//   --disable-prompt-on-repost                    → "confirm form resubmission" on reload()/goBack()
//   --disable-search-engine-choice-screen         → EU search-engine chooser on first load

import { chromium } from 'patchright';
import { resolveKernelExecutable, readKernelVersion } from './kernel-manager.js';
import { isGpmKernel, ensureGpmConfig, validateGpmConfig, applyProxyGeo, writeGpmConfig, gpmLaunchArgs } from './gpm-config.js';
import { resolveProxyGeo } from './proxy-geo.js';
import { needsForwarder, startProxyForwarder } from './proxy-forwarder.js';
import { isSsmaMode, spawnOrbita, needsCookieSeed, orbitaDataDir } from './orbita-mode.js';
import { enableHumanMouse } from './human-mouse.js';

const DISABLED_VALUES = new Set(['0', 'false', 'off', 'no']);

// Default window size for GPM-core profiles (override with GPM_WINDOW_WIDTH / GPM_WINDOW_HEIGHT).
export const GPM_WINDOW_WIDTH = Number(process.env.GPM_WINDOW_WIDTH) || 1400;
export const GPM_WINDOW_HEIGHT = Number(process.env.GPM_WINDOW_HEIGHT) || 1080;

/**
 * Resolve the ignore list from the STEALTH_IGNORE_DEFAULT_ARGS env var:
 *   unset / "1" / "true"  → default list above
 *   "0" / "false" / "off" → disabled (Playwright defaults, i.e. old behaviour)
 *   "--flag-a,--flag-b"   → custom list (lets a single flag be pulled without a redeploy)
 */
export function resolveIgnoreDefaultArgs(envValue = process.env.STEALTH_IGNORE_DEFAULT_ARGS) {
    const raw = (envValue ?? '').trim();
    if (raw === '' || raw === '1' || raw.toLowerCase() === 'true') return [...STEALTH_IGNORE_DEFAULT_ARGS];
    if (DISABLED_VALUES.has(raw.toLowerCase())) return [];
    return raw.split(',').map(s => s.trim()).filter(s => s.startsWith('--'));
}

/**
 * Build the options object for chromium.launchPersistentContext().
 *
 * @param {object|null} profile   profile row (uses .proxy / .use_proxy); null = no proxy
 * @param {object}      opts
 * @param {Function}    opts.parseProxy  proxy string → Playwright proxy config
 * @param {Function}    [opts.log]       receives a "Using proxy: ..." line when a proxy is applied
 * @param {string[]}    [opts.extraArgs] additional Chrome args (e.g. --window-size)
 * @param {object}      [opts.viewport]  Playwright viewport option
 */
export function buildBrowserLaunchOptions(profile, { parseProxy, log, extraArgs = [], viewport } = {}) {
    const ignoreDefaultArgs = resolveIgnoreDefaultArgs();
    const options = {
        headless: false,
        // Keep Chrome's own sandbox on (Playwright adds --no-sandbox unless told otherwise).
        chromiumSandbox: true,
        args: [...extraArgs]
    };
    if (ignoreDefaultArgs.length > 0) options.ignoreDefaultArgs = ignoreDefaultArgs;
    if (viewport !== undefined) options.viewport = viewport;

    if (profile && profile.proxy && profile.use_proxy !== 0 && typeof parseProxy === 'function') {
        const proxyConfig = parseProxy(profile.proxy);
        if (proxyConfig) {
            options.proxy = proxyConfig;
            if (typeof log === 'function') {
                log(`Using proxy: ${proxyConfig.server}${proxyConfig.username ? ' (with auth)' : ''}`);
            }
        }
    }
    return options;
}

// Legacy use_patchright=0 is the schema default on existing profiles.
// Only a valid custom kernel overrides installed Chrome.
export function resolveBrowserEngine(profile, options = {}, resolveKernel = resolveKernelExecutable) {
    if (profile && typeof profile.kernel_path === 'string' && profile.kernel_path.trim()) {
        const executablePath = resolveKernel(profile.kernel_path);
        if (executablePath) {
            return { engine: 'kernel', options: { ...options, executablePath } };
        }
        console.warn(`[browser-launch] kernel not found: "${profile.kernel_path}" — falling back to default engine`);
    }
    const chrome = { channel: 'chrome', headless: false, viewport: null, chromiumSandbox: true };
    if (options.proxy) chrome.proxy = options.proxy;
    return { engine: 'patchright', options: chrome };
}

/**
 * A GPM Chromium core reads its fingerprint from <user-data-dir>/Default/GPMSoft/gpm_fg.dat.
 * Create it on first launch (kept afterwards so the profile identity stays stable).
 * Never throws: a failure here must not stop uploads.
 */
export async function prepareGpmKernelProfile(engine, options, userDataDir, profile, deps = {}) {
    if (engine !== 'kernel' || !isGpmKernel(options.executablePath)) return null;
    try {
        const kernelVersion = readKernelVersion(options.executablePath);
        const { created, config } = ensureGpmConfig(userDataDir, { name: profile?.name, kernelVersion });
        const tag = `[${profile?.name ?? 'profile'}]`;
        // Match the GPM launcher: same switches, and a real window (no 1280x720 viewport
        // emulation) so screen / innerWidth / outerWidth agree like in GPM.
        options.args = [...(options.args || []), ...gpmLaunchArgs(userDataDir)];
        // Chrome's own default window is narrow (~930px). Open wider, keeping the
        // usual full height (Chrome clamps the size to the screen's work area).
        if (!options.args.some((a) => a.startsWith('--window-size'))) {
            options.args.push(`--window-size=${GPM_WINDOW_WIDTH},${GPM_WINDOW_HEIGHT}`);
        }
        if (options.viewport === undefined) options.viewport = null;
        if (created) console.log(`${tag} GPM core ${kernelVersion || ''}: created gpm_fg.dat`);
        // Align timezone / geolocation / WebRTC IP with the proxy exit (cached per proxy).
        if (options.proxy) {
            const geo = await resolveProxyGeo(userDataDir, options.proxy, deps);
            if (geo && applyProxyGeo(config, geo)) {
                writeGpmConfig(userDataDir, config);
                console.log(`${tag} GPM config aligned to proxy: ${geo.timezone} (${geo.country || '?'}) ${geo.ip || ''}`);
            } else if (!geo) {
                console.warn(`${tag} proxy geo lookup failed — timezone/geo left as is`);
            }
        }
        const { errors, warnings } = validateGpmConfig(config, { kernelVersion });
        errors.forEach((e) => console.error(`${tag} GPM config ERROR: ${e}`));
        warnings.forEach((w) => console.warn(`${tag} GPM config warning: ${w}`));
        return config;
    } catch (err) {
        console.warn(`[browser-launch] could not prepare GPM config: ${err.message}`);
        return null;
    }
}

export async function launchProfileBrowser(userDataDir, profile, browserOptions) {
    if (isSsmaMode(profile)) return launchSsmaBrowser(userDataDir, profile, browserOptions);
    const { engine, options } = resolveBrowserEngine(profile, browserOptions);
    const gpmConfig = await prepareGpmKernelProfile(engine, options, userDataDir, profile);
    // Installed Chrome must never see the proxy's login request, or it shows its own dialog.
    const forwarder = engine === 'patchright' && needsForwarder(options.proxy)
        ? await startProxyForwarder(options.proxy)
        : null;
    if (forwarder) options.proxy = { server: forwarder.server };
    let context;
    try {
        context = await chromium.launchPersistentContext(userDataDir, options);
    } catch (err) {
        forwarder?.close();
        throw err;
    }
    if (forwarder) context.once('close', forwarder.close);
    if (gpmConfig) await widenGpmWindow(context);
    return context;
}

// SSMA-style mode. Like SSMATool, the browser is started as a plain process and the driver
// attaches to it afterwards, so it runs without the switches a driver-launched browser gets.
async function launchSsmaBrowser(userDataDir, profile, browserOptions = {}) {
    const orbita = await spawnOrbita(userDataDir, profile, browserOptions.proxy, undefined, { automation: true });
    try {
        const browser = await chromium.connectOverCDP(orbita.endpoint);
        const context = browser.contexts()[0];
        // Closing an attached context only drops the connection: end the process instead.
        context.close = () => orbita.close();
        enableHumanMouse(context);
        return context;
    } catch (err) {
        await orbita.close();
        throw err;
    }
}

/**
 * Open an SSMA-mode profile for manual use, with no automation channel.
 * Stored cookies can only be added through automation, so when they are new a short
 * automated session adds them first and closes before the real window opens.
 */
export async function openSsmaManually(userDataDir, profile, browserOptions, { url, injectCookies }) {
    const dataDir = orbitaDataDir(userDataDir);
    if (needsCookieSeed(dataDir, profile)) {
        const context = await launchSsmaBrowser(userDataDir, profile, browserOptions);
        try {
            await injectCookies(context); // records the seed itself, only when it worked
        } finally {
            await context.close();
        }
    }
    return spawnOrbita(userDataDir, profile, browserOptions.proxy, url);
}

// Upload always prefers installed Chrome. A valid custom kernel still takes priority.
export function launchUploadBrowser(userDataDir, profile, { parseProxy, log } = {}) {
    return launchProfileBrowser(userDataDir, profile,
        buildBrowserLaunchOptions(profile, { parseProxy, log }));
}

/**
 * An existing profile reopens at its saved window size, which ignores --window-size.
 * Widen it (height untouched) when it is narrower than GPM_WINDOW_WIDTH. Never throws.
 */
async function widenGpmWindow(context) {
    try {
        const page = context.pages()[0] || await context.newPage();
        const cdp = await context.newCDPSession(page);
        const { windowId, bounds } = await cdp.send('Browser.getWindowForTarget');
        if (bounds.windowState === 'normal' && bounds.width < GPM_WINDOW_WIDTH) {
            await cdp.send('Browser.setWindowBounds', { windowId, bounds: { width: GPM_WINDOW_WIDTH } });
        }
        await cdp.detach().catch(() => {});
    } catch (err) {
        console.warn(`[browser-launch] could not widen GPM window: ${err.message}`);
    }
}
