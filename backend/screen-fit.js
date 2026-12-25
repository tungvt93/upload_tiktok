// Makes a profile window usable on low-resolution machines: the TikTok editor (sounds panel,
// volume input) needs a wide page, so on a small screen Chrome is started zoomed out and the
// window is kept inside the screen.
import { execFile } from 'node:child_process';

// Default window size (override with GPM_WINDOW_WIDTH / GPM_WINDOW_HEIGHT).
export const WINDOW_WIDTH = Number(process.env.GPM_WINDOW_WIDTH) || 1400;
export const WINDOW_HEIGHT = Number(process.env.GPM_WINDOW_HEIGHT) || 1080;
// Below this height the editor gets cramped, so the page is zoomed out instead.
const MIN_HEIGHT = Math.min(800, WINDOW_HEIGHT);
const MIN_SCALE = 0.5;
const CACHE_MS = 60_000; // short: the resolution changes when a remote desktop reconnects

// Physical pixels of the primary screen without the taskbar, plus the Windows display scale.
const SCREEN_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -Name Dpi -Namespace Win -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();'
[void][Win.Dpi]::SetProcessDPIAware()
$a = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
$g = [System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero)
"$($a.X) $($a.Y) $($a.Width) $($a.Height) $([int]$g.DpiX)"
`;

let cached = null;

/** @returns {Promise<{x,y,width,height,scale}|null>} null when it cannot be read (never throws) */
export function getScreenArea() {
    if (process.platform !== 'win32') return Promise.resolve(null);
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.promise;
    const promise = new Promise((resolve) => {
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SCREEN_SCRIPT],
            { windowsHide: true, timeout: 15_000 }, (err, stdout) => {
                const [x, y, width, height, dpi] = String(stdout || '').trim().split(/\s+/).map(Number);
                if (err || !(width > 0 && height > 0 && dpi > 0)) {
                    console.warn(`[screen-fit] could not read the screen size: ${err?.message || 'bad output'}`);
                    cached = null;
                    return resolve(null);
                }
                resolve({ x, y, width, height, scale: dpi / 96 });
            });
    });
    cached = { at: Date.now(), promise };
    return promise;
}

/** Scale Chrome must run at so the wanted window fits; null = the normal scale already fits. */
export function computeScale(area) {
    if (!area) return null;
    const fit = Math.floor(Math.min(area.width / WINDOW_WIDTH, area.height / MIN_HEIGHT) * 100) / 100;
    return fit < area.scale ? Math.max(MIN_SCALE, fit) : null;
}

/** New window bounds (in Chrome's scaled pixels), or null when nothing has to change. */
export function computeBounds(bounds, area, scale) {
    if (bounds.windowState !== 'normal') return null;
    const next = { width: Math.max(bounds.width, WINDOW_WIDTH) };
    if (area) {
        const s = scale ?? area.scale;
        const left = Math.ceil(area.x / s);
        const top = Math.ceil(area.y / s);
        const maxWidth = Math.floor(area.width / s);
        const maxHeight = Math.floor(area.height / s);
        // A window the user keeps on a second monitor stays there.
        const onPrimary = bounds.left > left - 50 && bounds.left < left + maxWidth
            && bounds.top > top - 50 && bounds.top < top + maxHeight;
        if (onPrimary) {
            next.width = Math.min(next.width, maxWidth);
            next.height = Math.min(Math.max(bounds.height, MIN_HEIGHT), maxHeight);
            next.left = Math.max(left, Math.min(bounds.left, left + maxWidth - next.width));
            next.top = Math.max(top, Math.min(bounds.top, top + maxHeight - next.height));
        }
    }
    return Object.keys(next).some((k) => next[k] !== bounds[k]) ? next : null;
}

/** An existing profile reopens at its saved size/position, so correct it after launch. Never throws. */
export async function fitWindow(context, area, scale) {
    try {
        const page = context.pages()[0] || await context.newPage();
        const cdp = await context.newCDPSession(page);
        const { windowId, bounds } = await cdp.send('Browser.getWindowForTarget');
        const next = computeBounds(bounds, area, scale);
        if (next) await cdp.send('Browser.setWindowBounds', { windowId, bounds: next });
        await cdp.detach().catch(() => {});
    } catch (err) {
        console.warn(`[screen-fit] could not resize the window: ${err.message}`);
    }
}
