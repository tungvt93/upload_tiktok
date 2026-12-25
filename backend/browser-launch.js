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
import { getScreenArea, fitScale, fitBounds } from './screen-fit.js';

const DISABLED_VALUES = new Set(['0', 'false', 'off', 'no']);

// One standard window size for every profile we open (override with
// BROWSER_WINDOW_WIDTH / BROWSER_WINDOW_HEIGHT). Chrome clamps this to the screen's
// work area, so a value taller than the display is safe.
export const BROWSER_WINDOW_WIDTH = Number(process.env.BROWSER_WINDOW_WIDTH) || 1400;
export const BROWSER_WINDOW_HEIGHT = Number(process.env.BROWSER_WINDOW_HEIGHT) || 1080;

/**
 * Windows display scaling (125%, 150%, ...) multiplies everything Chrome is told to do:
 * a 1400-pixel window becomes 2100 physical pixels at 150%, filling the screen, and the
 * page renders at 1400/1.5 CSS pixels so every element looks blown up. That is the
 * "zoomed, far too big" window, and it differs per machine, which is exactly what one
 * standard size is meant to avoid. Pin the scale so the standard means the same
 * everywhere. BROWSER_DEVICE_SCALE_FACTOR=0 (or "auto") follows the machine's own
 * scaling instead; a number sets it explicitly.
 */
export function resolveDeviceScaleFactor(envValue = process.env.BROWSER_DEVICE_SCALE_FACTOR) {
    const raw = (envValue ?? '').trim().toLowerCase();
    if (raw === '') return 1;
    if (raw === '0' || raw === 'auto' || DISABLED_VALUES.has(raw)) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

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
 * @param {object|null} [opts.viewport]  Playwright viewport option. Omitted means
 *   `null` (no emulation: the page is exactly the real window, so screen / innerWidth /
 *   outerWidth agree). Playwright's own default would be an emulated 1280x720, which
 *   renders the page at a size unrelated to the window and looks zoomed.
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
    options.viewport = viewport === undefined ? null : viewport;
    // Only size the window ourselves in real-window mode; an explicit viewport makes
    // Playwright size the window to match, and --window-size would fight it.
    if (options.viewport === null && !options.args.some((a) => a.startsWith('--window-size'))) {
        options.args.push(`--window-size=${BROWSER_WINDOW_WIDTH},${BROWSER_WINDOW_HEIGHT}`);
    }
    const scaleFactor = resolveDeviceScaleFactor();
    if (scaleFactor !== null && !options.args.some((a) => a.startsWith('--force-device-scale-factor'))) {
        options.args.push(`--force-device-scale-factor=${scaleFactor}`);
    }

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

const SCALE_FLAG = '--force-device-scale-factor=';

/**
 * On a screen too small for the standard window, lower the pinned scale so the whole
 * browser is zoomed out. An explicit BROWSER_DEVICE_SCALE_FACTOR is left as it is.
 * Returns the scale Chrome will run at.
 */
function fitScaleToScreen(options, area, profile) {
    const args = options.args || [];
    const index = args.findIndex((a) => a.startsWith(SCALE_FLAG));
    if (index === -1) return area?.scale ?? 1;
    const pinned = Number(args[index].slice(SCALE_FLAG.length)) || 1;
    if ((process.env.BROWSER_DEVICE_SCALE_FACTOR ?? '').trim() !== '') return pinned;
    const scale = fitScale(area, { width: BROWSER_WINDOW_WIDTH, height: BROWSER_WINDOW_HEIGHT }, pinned);
    if (scale !== pinned) {
        options.args = args.map((a, i) => (i === index ? `${SCALE_FLAG}${scale}` : a));
        console.log(`[${profile?.name ?? 'profile'}] small screen ${area.width}x${area.height}: browser scale ${scale}`);
    }
    return scale;
}

/**
 * launchPersistentContext() on the engine selected for this profile.
 * Patchright is imported on first use so Playwright-only profiles never load it.
 */
export async function launchProfileBrowser(userDataDir, profile, browserOptions, { getArea = getScreenArea } = {}) {
    const { engine, options } = resolveBrowserEngine(profile, browserOptions);
    const area = await getArea();
    const scale = fitScaleToScreen(options, area, profile);
    await prepareGpmKernelProfile(engine, options, userDataDir, profile);
    const chromium = (engine === 'patchright' || engine === 'kernel')
        ? (await import('patchright')).chromium
        : playwrightChromium;
    const context = await chromium.launchPersistentContext(userDataDir, options);
    if (options.viewport === null) await applyStandardWindowSize(context, area, scale);
    return context;
}

/**
 * A profile that has been opened before reopens at the size and state Chrome saved in its
 * user-data dir, which overrides --window-size: a profile left maximized, or dragged
 * larger once, comes back that way forever. Put it back to exactly the standard size, so
 * every profile on every machine opens the same, but never
 * outside the screen. Never throws: sizing must not stop an upload.
 */
async function applyStandardWindowSize(context, area, scale) {
    try {
        const page = context.pages()[0] || await context.newPage();
        const cdp = await context.newCDPSession(page);
        try {
            let { windowId, bounds } = await cdp.send('Browser.getWindowForTarget');
            // A maximized or fullscreen window ignores width and height, so restore it first.
            if (bounds.windowState !== 'normal') {
                await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
                ({ bounds } = await cdp.send('Browser.getWindowForTarget'));
            }
            await cdp.send('Browser.setWindowBounds', {
                windowId,
                bounds: fitBounds(bounds, { width: BROWSER_WINDOW_WIDTH, height: BROWSER_WINDOW_HEIGHT }, area, scale)
            });
        } finally {
            await cdp.detach().catch(() => { });
        }
    } catch (err) {
        console.warn(`[browser-launch] could not apply standard window size: ${err.message}`);
    }
}
