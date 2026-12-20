// "SSMA-style" browser mode (profiles.browser_mode = 'ssma').
//
// Runs an Orbita core from <repo>/kernels/orbita-browser-NNN. Orbita reads its fingerprint
// from the `gologin` key of <user-data-dir>/Default/Preferences. We generate that config
// ourselves, once per profile, and keep it in orbita_fp.json so the identity stays stable.
// The config follows the one SSMATool writes: each profile reports its own graphics card,
// screen, font list and media devices.
//
// The mode has its own user-data-dir (<profile>/OrbitaProfile): Orbita is older than the
// installed Chrome, and a Chrome profile must not be opened by an older version.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { listKernels, readKernelVersion, KERNELS_DIR } from './kernel-manager.js';
import { resolveProxyGeo } from './proxy-geo.js';
import { needsForwarder, startProxyForwarder } from './proxy-forwarder.js';
import { BASE_FONTS, WEBGL_FUNCTIONS } from './orbita-template.js';

export const BROWSER_MODES = Object.freeze(['default', 'ssma']);
export const ORBITA_DIR = 'OrbitaProfile';
const IDENTITY_FILE = 'orbita_fp.json';
const SEED_FILE = 'orbita_cookies.sha256';
// No WebRTC switch, as in SSMATool: Orbita itself reports the proxy's exit IP as the public
// address (measured). A switch that blocks UDP leaves no public address at all.
const DEBUG_PORT_FILE = 'DevToolsActivePort';

export const isSsmaMode = (profile) => profile?.browser_mode === 'ssma';
export const normalizeBrowserMode = (value) => (BROWSER_MODES.includes(value) ? value : null);
export const orbitaDataDir = (userDataDir) => path.join(userDataDir, ORBITA_DIR);

/** Newest Orbita core under kernels/. Throws: falling back to Chrome would change the identity. */
export function findOrbita(kernels = listKernels()) {
    const major = (k) => Number(/(\d+)$/.exec(k.name)?.[1] || 0);
    const found = kernels.filter((k) => /^orbita-browser-\d+$/i.test(k.name)).sort((a, b) => major(b) - major(a))[0];
    if (!found) throw new Error('Chế độ Kiểu SSMA cần Orbita trong thư mục kernels/orbita-browser-NNN');
    return found.executable;
}

// Per-profile choices. They mirror what SSMATool writes for its Orbita 146 profiles.
// GPU names are all NVIDIA Turing cards, the family the WebGL template describes.
const GPU_MODELS = Object.freeze([
    'GTX 1630', 'GTX 1650', 'GTX 1650 SUPER', 'GTX 1650 Ti', 'GTX 1660', 'GTX 1660 SUPER', 'GTX 1660 Ti',
    'RTX 2060', 'RTX 2060 SUPER', 'RTX 2070', 'RTX 2070 SUPER', 'RTX 2080', 'RTX 2080 SUPER', 'RTX 2080 Ti'
]);
const SCREENS = Object.freeze([[1920, 1080], [1920, 1080], [1920, 1200], [2048, 1152], [2560, 1440]]);
const OPTIONAL_FONTS = Object.freeze([
    'Arial Nova', 'Bahnschrift SemiBold', 'Calisto MT', 'Century', 'Segoe UI Semibold', 'Segoe UI Semilight'
]);
const TASKBAR_HEIGHT = 40;

/** Random values that make up one profile's identity. */
export function createIdentity(random = () => crypto.randomInt(0, 2 ** 31) / 2 ** 31) {
    const pick = (list) => list[Math.floor(random() * list.length)];
    const [width, height] = pick(SCREENS);
    return {
        cores: pick([4, 6, 8, 8, 8, 12, 12, 16]),
        memory: pick([4, 8, 8, 8]),
        canvasNoise: 0.05 + random() * 0.9,
        rectNoise: 1 + random() * 8,
        audioNoise: (1 + random() * 8) * 1e-7,
        gpu: pick(GPU_MODELS),
        screen: { width, height },
        fonts: OPTIONAL_FONTS.filter(() => random() < 0.5),
        media: {
            audioInputs: pick([1, 2, 2]), audioOutputs: pick([1, 2, 2, 3, 4]), videoInputs: pick([0, 1, 1]),
            uid: crypto.randomBytes(31).toString('hex')
        }
    };
}

function loadIdentity(dataDir) {
    const file = path.join(dataDir, IDENTITY_FILE);
    let stored = null;
    if (fs.existsSync(file)) stored = JSON.parse(fs.readFileSync(file, 'utf8')); // corrupt → throw, never swap identity silently
    // An identity saved by an older version keeps its values and only gains the new fields.
    const identity = { ...createIdentity(), ...stored };
    if (!stored || Object.keys(identity).some((key) => !(key in stored))) {
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(file, JSON.stringify(identity, null, 2));
    }
    return identity;
}

/** The identity's screen, unless the real one is larger: a window cannot be bigger than its screen. */
function reportedScreen(identity, real) {
    const fits = identity.screen && identity.screen.width >= real.width && identity.screen.height >= real.height;
    return { ...(fits ? identity.screen : real), scale: real.scale };
}

// Client-hint brands SSMATool writes for Orbita 146. No version = the browser's own.
const UA_BRANDS = Object.freeze([['Not.A/Brand', '24'], ['Chromium'], ['Google Chrome']]);

const DEFAULT_PORTS = Object.freeze({ http: '80', https: '443', socks4: '1080', socks5: '1080' });

/** The proxy as SSMATool describes it in the config. */
function proxyBlock(proxy) {
    let url = null;
    try { url = proxy?.server ? new URL(proxy.server) : null; } catch { /* unparsable → none */ }
    if (!url) return { mode: 'none', host: '', port: '', username: '', password: '' };
    const scheme = url.protocol.replace(':', '');
    return {
        mode: scheme === 'https' ? 'http' : scheme, host: url.hostname,
        port: url.port || DEFAULT_PORTS[scheme] || '', // URL drops a scheme's default port
        username: proxy.username || '', password: proxy.password || '',
        autoProxyRegion: true, torProxyRegion: false, changeIpUrl: null, id: null
    };
}

/**
 * The `gologin` preferences block.
 * `spoofGpu` must only be true on an NVIDIA machine: the reported card has to match what renders.
 */
export function buildOrbitaConfig({ identity, version, screen: realScreen, timezone, geo, proxy, name = '', spoofGpu = false }) {
    const major = version.split('.')[0];
    const screen = reportedScreen(identity, realScreen);
    // Full version on purpose: Orbita itself reduces it to NNN.0.0.0 for websites and
    // takes the client-hint full version from it.
    const userAgent = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`;
    const languages = 'en-US,en';
    const config = {
        os: 'win', browserType: 'chrome', name, profile_id: name,
        userAgent, uaFullVersion: version, engine_version: `${major}.0.0.0`, fp_schema_version: 4,
        userAgentMetadata: {
            architecture: 'x86', bitness: '64', mobile: false, model: '', platform: 'Windows', platformVersion: '10.0.0', wow64: false,
            brands: UA_BRANDS.map(([brand, v]) => ({ brand, version: v || major })),
            fullVersion: version,
            fullVersionList: UA_BRANDS.map(([brand, v]) => ({ brand, version: v ? `${v}.0.0.0` : version }))
        },
        navigator: {
            userAgent, platform: 'Win32', language: languages, resolution: `${screen.width}x${screen.height}`,
            hardwareConcurrency: identity.cores, deviceMemory: identity.memory, maxTouchPoints: 0, doNotTrack: true
        },
        hardwareConcurrency: identity.cores,
        deviceMemory: identity.memory * 1024,
        doNotTrack: true,
        language: languages, languages, langHeader: languages,
        devicePixelRatio: screen.scale,
        screenWidth: screen.width, screenHeight: screen.height,
        screen: {
            width: screen.width, height: screen.height,
            availWidth: screen.width, availHeight: screen.height - TASKBAR_HEIGHT, availLeft: 0, availTop: 0,
            colorDepth: 24, pixelDepth: 24
        },
        // Orbita only accepts a non-integer here (it logs a type error for 1), hence SSMATool's 1.00000001.
        mobile: {
            enable: false, width: screen.width, height: screen.height,
            device_scale_factor: Number.isInteger(screen.scale) ? screen.scale + 1e-8 : screen.scale
        },
        canvasMode: 'noise', canvasNoise: identity.canvasNoise,
        canvas: { mode: 'noise', noise: identity.canvasNoise },
        // SSMATool leaves ClientRects noise off and sets no WebGL image noise.
        get_client_rects_noise: identity.rectNoise, client_rects_noise_enable: false,
        audioContext: { enable: true, noiseValue: identity.audioNoise },
        fonts: {
            enableMasking: true, enableDomRect: true,
            families: [...BASE_FONTS, ...identity.fonts].sort(),
            genericFamilies: { standard: 'Arial', serif: 'Times New Roman', sansSerif: 'Arial', fixed: 'Courier New' }
        },
        mediaDevices: { enable: true, ...identity.media },
        plugins: { all_enable: true, flash_enable: false },
        googleServicesEnabled: true,
        timezone: { id: timezone },
        // TikTok tabs are muted, as in SSMATool.
        profile: {
            content_settings: { exceptions: { sound: {
                'https://[*.]tiktok.com:443,*': { last_modified: '0', setting: 2 },
                'https://www.tiktok.com:443,*': { last_modified: '0', setting: 2 }
            } } },
            default_content_setting_values: { sound: 2 }
        },
        proxy: proxyBlock(proxy) // traffic still goes through the --proxy-server switch
    };
    if (spoofGpu) {
        config.glBackend = 'd3d11';
        config.webgl = {
            metadata: {
                mode: true, vendor: 'Google Inc. (NVIDIA)',
                renderer: `ANGLE (NVIDIA, NVIDIA GeForce ${identity.gpu} Direct3D11 vs_5_0 ps_5_0, D3D11)`
            }
        };
        config.webglParams = {
            antialiasing: true, textureMaxAnisotropyExt: 16,
            supportedFunctions: WEBGL_FUNCTIONS.map((fn) => ({ name: fn, supported: true }))
        };
        config.webGpu = {
            supportedAdapters: { highPerformance: { info: { architecture: 'turing', description: '', device: '', vendor: 'nvidia' } } }
        };
    }
    if (geo) {
        const position = { latitude: geo.latitude, longitude: geo.longitude, accuracy: 100 };
        config.geoLocation = position;
        config.geolocation = { fillBasedOnIp: true, latitude: geo.latitude, longitude: geo.longitude };
    }
    return config;
}

const SSMA_WINDOW = Object.freeze({ left: 10, top: 10, right: 1245, bottom: 1022, maximized: false });

/** Merge the config into Preferences, keeping everything the browser stored there. */
export function writeOrbitaPreferences(dataDir, config) {
    const file = path.join(dataDir, 'Default', 'Preferences');
    let prefs = {};
    if (fs.existsSync(file)) prefs = JSON.parse(fs.readFileSync(file, 'utf8'));
    prefs.gologin = config;
    prefs.intl = { ...prefs.intl, accept_languages: config.languages, selected_languages: config.languages };
    // Orbita does not copy these two from the config; SSMATool sets them in the browser's own keys.
    prefs.profile = {
        ...prefs.profile,
        default_content_setting_values: { ...prefs.profile?.default_content_setting_values, sound: 2 }
    };
    // First launch only: SSMATool's window instead of Chrome's narrow default. Later the browser keeps its own.
    prefs.browser = { window_placement: SSMA_WINDOW, ...prefs.browser };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(prefs));
}

/**
 * Set the browser's own proxy setting to the server used for this launch (or clear it).
 * Orbita adds the config's proxy login to this stored setting and then uses it in place of
 * the --proxy-server switch, so one left from an earlier launch points at a port that is
 * gone and every page fails with ERR_PROXY_CONNECTION_FAILED. SSMATool writes it each time too.
 */
export function writeProxyPreference(dataDir, server) {
    const file = path.join(dataDir, 'Default', 'Preferences');
    const prefs = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (server) prefs.proxy = { mode: 'fixed_servers', server, bypass_list: '127.0.0.1;localhost' };
    else delete prefs.proxy;
    fs.writeFileSync(file, JSON.stringify(prefs));
}

// Primary screen in CSS pixels, read once per process.
let screenPromise;
function readScreen() {
    screenPromise ??= new Promise((resolve) => {
        const script = 'Add-Type -AssemblyName System.Windows.Forms; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; "$($b.Width)x$($b.Height)"';
        execFile('powershell.exe', ['-NoProfile', '-Command', script], { windowsHide: true, timeout: 15000 }, (err, out) => {
            const m = /(\d{3,5})x(\d{3,5})/.exec(out || '');
            resolve(m ? { width: +m[1], height: +m[2], scale: 1 } : { width: 1920, height: 1080, scale: 1 });
        });
    });
    return screenPromise;
}

// Whether this machine renders on an NVIDIA card, read once per process.
let nvidiaPromise;
function hasNvidiaGpu() {
    nvidiaPromise ??= new Promise((resolve) => {
        const script = '(Get-CimInstance Win32_VideoController).Name -join "|"';
        execFile('powershell.exe', ['-NoProfile', '-Command', script], { windowsHide: true, timeout: 15000 }, (err, out) => {
            resolve(/nvidia/i.test(out || ''));
        });
    });
    return nvidiaPromise;
}

/** Write the config for this launch. Returns { dataDir, executablePath, args, fonts }. */
export async function prepareOrbita(userDataDir, profile, proxy, deps = {}) {
    const executablePath = deps.executablePath || findOrbita();
    const version = readKernelVersion(executablePath);
    if (!version) throw new Error(`Không đọc được phiên bản Orbita: ${executablePath}`);
    const dataDir = orbitaDataDir(userDataDir);
    const identity = loadIdentity(dataDir);
    let geo = null;
    if (proxy) {
        geo = await resolveProxyGeo(dataDir, proxy, deps);
        if (!geo) console.warn(`[${profile?.name ?? 'profile'}] proxy geo lookup failed — using this machine's timezone`);
    }
    const config = buildOrbitaConfig({
        identity, version, geo, proxy,
        screen: deps.screen || await readScreen(),
        spoofGpu: deps.nvidia ?? await hasNvidiaGpu(),
        timezone: geo?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,
        name: profile?.name
    });
    writeOrbitaPreferences(dataDir, config);
    return { dataDir, executablePath, args: ['--lang=en-US'], fonts: config.fonts.families };
}

// The version prefix makes every profile take its stored cookies once more. 'v3': automated
// runs used to replace the cookies with ones that ended with the session.
const cookieHash = (profile) => crypto.createHash('sha256').update('v3' + (profile?.cookies || '')).digest('hex');

/**
 * True when the stored cookies are not in the browser profile yet (new profile, or cookies changed).
 * `dataDir` is the profile's user-data-dir; every browser mode uses this record.
 */
export function needsCookieSeed(dataDir, profile) {
    if (!profile?.cookies?.trim()) return false;
    try { return fs.readFileSync(path.join(dataDir, SEED_FILE), 'utf8') !== cookieHash(profile); } catch { return true; }
}
export function markCookiesSeeded(dataDir, profile) {
    fs.writeFileSync(path.join(dataDir, SEED_FILE), cookieHash(profile));
}

// Font masking. Orbita ignores the font list in its config (measured: every font installed on
// the machine stays visible to websites). SSMATool therefore starts the browser through a
// small launcher that loads fontmask.dll into it, and the DLL limits the system font list to
// the names in a config file. Both files are SSMATool's own (<SSMATool>/font_native); they
// are looked for in FONTMASK_DIR, then in <repo>/kernels/font_native.
const FONTMASK_FILES = Object.freeze({ launcher: 'fontmask_launch.exe', dll: 'fontmask.dll' });
const FONTMASK_CONFIG = 'fontmask.cfg';
const FONTMASK_LOG = 'fontmask.log';

/** { launcher, dll } from the first folder that has both files, or null. */
export function findFontMask(dirs = [process.env.FONTMASK_DIR, path.join(KERNELS_DIR, 'font_native')]) {
    for (const dir of dirs.filter(Boolean)) {
        const found = { launcher: path.join(dir, FONTMASK_FILES.launcher), dll: path.join(dir, FONTMASK_FILES.dll) };
        if (fs.existsSync(found.launcher) && fs.existsSync(found.dll)) return found;
    }
    return null;
}

/** The list of fonts this profile may show, in the format fontmask.dll reads. Returns the file. */
export function writeFontMaskConfig(dataDir, fonts) {
    const file = path.join(dataDir, FONTMASK_CONFIG);
    fs.writeFileSync(file, `${fonts.map((font) => `allow=${font}`).join('\n')}\n`);
    return file;
}

/** Pid of the browser the launcher started (the launcher stays as its parent), or null. */
function launchedBrowserPid(launcherPid) {
    return new Promise((resolve) => {
        const script = `(Get-CimInstance Win32_Process -Filter "ParentProcessId=${launcherPid} and Name='chrome.exe'").ProcessId`;
        execFile('powershell.exe', ['-NoProfile', '-Command', script], { windowsHide: true, timeout: 15000 }, (err, out) => {
            resolve(Number(/\d+/.exec(out || '')?.[0]) || null);
        });
    });
}

let warnedNoFontMask = false;

/** Port Chrome wrote after start. Rejects when the browser exits or nothing shows up in time. */
async function readDebugPort(file, isClosed, timeoutMs = 30000) {
    for (const end = Date.now() + timeoutMs; Date.now() < end;) {
        if (isClosed()) throw new Error('Orbita đã thoát trước khi sẵn sàng');
        try {
            const port = Number(fs.readFileSync(file, 'utf8').split('\n')[0]);
            if (port > 0) return port;
        } catch { /* not written yet */ }
        await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('Orbita không mở cổng điều khiển');
}

/**
 * Start Orbita as a plain process, the way SSMATool does: only the switches a hand-opened
 * browser has. With `automation` it also opens a local debugging port (returned as
 * `endpoint`) for the driver to attach to; without it there is no automation channel at all.
 * Returns an object with the two things callers use from a context: on('close') and close().
 */
export async function spawnOrbita(userDataDir, profile, proxy, url, { automation = false, ...deps } = {}) {
    if (proxy?.username && !needsForwarder(proxy)) throw new Error('Kiểu SSMA chỉ hỗ trợ mật khẩu với proxy HTTP');
    const { dataDir, executablePath, args, fonts } = await prepareOrbita(userDataDir, profile, proxy, deps);
    const portFile = path.join(dataDir, DEBUG_PORT_FILE);
    if (automation) fs.rmSync(portFile, { force: true });
    // With font masking the launcher is what we start; it starts the browser and waits for it.
    const mask = deps.fontMask === undefined ? findFontMask() : deps.fontMask;
    let env = process.env;
    if (mask) {
        const log = path.join(dataDir, FONTMASK_LOG);
        fs.rmSync(log, { force: true }); // the DLL appends on every launch
        env = { ...process.env, GOL_FONTMASK: writeFontMaskConfig(dataDir, fonts), GOL_FONTMASK_LOG: log };
    } else if (!warnedNoFontMask) {
        warnedNoFontMask = true;
        console.warn('[orbita] Không tìm thấy fontmask_launch.exe / fontmask.dll (kernels/font_native): trình duyệt chạy không che font');
    }
    const forwarder = needsForwarder(proxy) ? await startProxyForwarder(proxy) : null;
    const server = forwarder?.server || proxy?.server;
    try {
        writeProxyPreference(dataDir, server);
    } catch (err) {
        forwarder?.close();
        throw err;
    }
    const child = spawn(mask ? mask.launcher : executablePath, [
        ...(mask ? [mask.dll, executablePath] : []),
        `--user-data-dir=${dataDir}`, '--no-first-run', '--no-default-browser-check', ...args,
        ...(server ? [`--proxy-server=${server}`] : []),
        ...(automation ? ['--remote-debugging-port=0'] : []),
        ...(url ? [url] : [])
    ], { stdio: 'ignore', env });

    const browser = new EventEmitter();
    let closed = false;
    const exited = new Promise((resolve) => child.once('exit', () => {
        closed = true;
        forwarder?.close();
        browser.emit('close');
        resolve();
    }));
    try {
        await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    } catch (err) {
        forwarder?.close();
        throw err;
    }
    browser.pid = child.pid;
    browser.close = async () => {
        if (closed) return;
        const kill = (pid, ...flags) => new Promise((r) => execFile('taskkill', ['/PID', String(pid), ...flags], { windowsHide: true }, () => r()));
        // Asks the window to close, so cookies are saved. Only the browser has a window.
        const browserPid = mask ? await launchedBrowserPid(child.pid) : child.pid;
        if (browserPid && !closed) await kill(browserPid);
        await Promise.race([exited, new Promise((r) => setTimeout(r, 8000))]);
        if (!closed) { await kill(child.pid, '/T', '/F'); await exited; }
    };
    if (automation) {
        try {
            browser.endpoint = `http://127.0.0.1:${await readDebugPort(portFile, () => closed)}`;
        } catch (err) {
            await browser.close();
            throw err;
        }
    }
    return browser;
}
