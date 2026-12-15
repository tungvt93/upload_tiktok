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

import { chromium as playwrightChromium } from 'playwright';
import { resolveKernelExecutable, readKernelVersion } from './kernel-manager.js';
import { isGpmKernel, ensureGpmConfig, validateGpmConfig, applyProxyGeo, writeGpmConfig, gpmLaunchArgs } from './gpm-config.js';
import { resolveProxyGeo } from './proxy-geo.js';
import { needsForwarder, startProxyForwarder } from './proxy-forwarder.js';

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
        args: ['--disable-blink-features=AutomationControlled', ...extraArgs]
    };
    if (ignoreDefaultArgs.length > 0) options.ignoreDefaultArgs = ignoreDefaultArgs;
    if (viewport) options.viewport = viewport;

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

/** A profile runs on Patchright only when its use_patchright flag is explicitly on. */
export function usesPatchright(profile) {
    return Boolean(profile) && Number(profile.use_patchright) === 1;
}

/**
 * Pick the browser engine for a profile.
 * - A profile with a valid kernel_path runs on that custom Chromium via Patchright.
 *   If the kernel is missing it logs a warning and falls back to the options below,
 *   so a bad path never stops uploads.
 * - Patchright otherwise runs on the installed Google Chrome (`channel: 'chrome'`);
 * - Playwright keeps its bundled Chromium.
 */
export function resolveBrowserEngine(profile, options = {}, resolveKernel = resolveKernelExecutable) {
    if (profile && typeof profile.kernel_path === 'string' && profile.kernel_path.trim()) {
        const executablePath = resolveKernel(profile.kernel_path);
        if (executablePath) {
            return { engine: 'kernel', options: { ...options, executablePath } };
        }
        console.warn(`[browser-launch] kernel not found: "${profile.kernel_path}" — falling back to default engine`);
    }
    if (usesPatchright(profile)) {
        return { engine: 'patchright', options: { ...options, channel: 'chrome' } };
    }
    return { engine: 'playwright', options };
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

/**
 * launchPersistentContext() on the engine selected for this profile.
 * Patchright is imported on first use so Playwright-only profiles never load it.
 */
export async function launchProfileBrowser(userDataDir, profile, browserOptions) {
    const { engine, options } = resolveBrowserEngine(profile, browserOptions);
    const gpmConfig = await prepareGpmKernelProfile(engine, options, userDataDir, profile);
    const chromium = (engine === 'patchright' || engine === 'kernel')
        ? (await import('patchright')).chromium
        : playwrightChromium;
    const context = await chromium.launchPersistentContext(userDataDir, options);
    if (gpmConfig) await widenGpmWindow(context);
    return context;
}

/**
 * Options for opening a profile to upload without a custom kernel: installed Chrome with
 * nothing customised (the setup Patchright recommends). Do not add args, userAgent or
 * headers here. The profile's own proxy is the only extra, and only when it is enabled.
 */
export function buildUploadLaunchOptions(profile, { parseProxy, log } = {}) {
    const options = { channel: 'chrome', headless: false, viewport: null };
    const { proxy } = buildBrowserLaunchOptions(profile, { parseProxy, log });
    if (proxy) options.proxy = proxy;
    return options;
}

/**
 * Open a profile for uploading. A profile with a valid kernel_path keeps its kernel and
 * the usual options; every other profile runs on installed Chrome via Patchright,
 * whatever its use_patchright flag says.
 */
export async function launchUploadBrowser(userDataDir, profile, { parseProxy, log } = {}) {
    if (resolveKernelExecutable(profile?.kernel_path)) {
        return launchProfileBrowser(userDataDir, profile, buildBrowserLaunchOptions(profile, { parseProxy, log }));
    }
    if (profile?.kernel_path?.trim()) {
        console.warn(`[browser-launch] kernel not found: "${profile.kernel_path}" — uploading with Chrome`);
    }
    const { chromium } = await import('patchright');
    const options = buildUploadLaunchOptions(profile, { parseProxy, log });
    if (!needsForwarder(options.proxy)) return chromium.launchPersistentContext(userDataDir, options);

    // Chrome must never see the proxy's login request, or it shows its own dialog.
    const forwarder = await startProxyForwarder(options.proxy);
    try {
        const context = await chromium.launchPersistentContext(userDataDir, { ...options, proxy: { server: forwarder.server } });
        context.once('close', forwarder.close);
        return context;
    } catch (err) {
        forwarder.close();
        throw err;
    }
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
