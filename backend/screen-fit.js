// Keeps profile windows usable on low-resolution machines. TikTok's editor (sounds panel,
// volume input) needs a wide page, so on a small screen the browser is started zoomed out
// and its window is kept inside the screen.
import { execFile } from 'node:child_process';

// Below this height the editor gets cramped, so the page is zoomed out instead.
const MIN_HEIGHT = 800;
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

/** Scale at which the standard window fits the screen, never above `scale` (the normal one). */
export function fitScale(area, standard, scale = 1) {
    if (!area) return scale;
    const minHeight = Math.min(MIN_HEIGHT, standard.height);
    const fit = Math.floor(Math.min(area.width / standard.width, area.height / minHeight) * 100) / 100;
    return fit < scale ? Math.max(MIN_SCALE, fit) : scale;
}

/** Bounds (in Chrome's scaled pixels) for a window at `bounds`: standard size, inside the screen. */
export function fitBounds(bounds, standard, area, scale = 1) {
    if (!area) return { ...standard };
    const left = Math.ceil(area.x / scale);
    const top = Math.ceil(area.y / scale);
    const maxWidth = Math.floor(area.width / scale);
    const maxHeight = Math.floor(area.height / scale);
    // A window kept on a second monitor stays there; only the primary screen is measured.
    const onPrimary = bounds.left > left - 50 && bounds.left < left + maxWidth
        && bounds.top > top - 50 && bounds.top < top + maxHeight;
    if (!onPrimary) return { ...standard };
    const width = Math.min(standard.width, maxWidth);
    const height = Math.min(standard.height, maxHeight);
    return {
        width,
        height,
        left: Math.max(left, Math.min(bounds.left, left + maxWidth - width)),
        top: Math.max(top, Math.min(bounds.top, top + maxHeight - height))
    };
}
