import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { parseProfilesJson, importProfilesJson } from './profile-json-import.js';
import { buildProfilesJsonExport } from './profile-json-export.js';
import { FingerprintGenerator } from 'fingerprint-generator';
import { FingerprintInjector } from 'fingerprint-injector';
import { exec, spawn, execSync, execFileSync } from 'child_process';
import axios from 'axios';
import {
    computeNextScheduledTime,
    computeAutoIncrementTime,
    parseScheduleValue,
    parseTikTokContentTimeText,
    formatScheduleValue,
    getScheduleHintText,
    inferScheduleFieldKind,
    sortScheduleInputs,
    displayedDateMatches,
    displayedTimeMatches,
    parseScheduleDateValue,
    isValidScheduleDateParts,
    looksLikeScheduledLabel,
    isScheduledStatusLabel
} from './schedule-utils.js';
import {
    initGroupSchema,
    listGroups,
    createGroup,
    renameGroup,
    deleteGroup,
    assertGroupExists
} from './group-store.js';
import { createProfileRecord } from './profile-store.js';
import {
  createJob, getJob, addClient, removeClient,
  pushEvent, appendResult, setProfileFollowers, markProfileDone, markError,
  markAllDone, cancelJob, isAborted, getExcelBuffer,
} from './stats-store.js';
import { runStatsForProfile } from './stats-automation.mjs';
import { buildBrowserLaunchOptions, launchProfileBrowser } from './browser-launch.js';
import { resolveKernelExecutable, readKernelVersion, listKernels } from './kernel-manager.js';
import { alignToKernel, validateFingerprint } from './fingerprint.js';
import { resolveDouyinVideoUrls, isDouyinVideoUrl, isDouyinNoteUrl, extractDouyinVideoId } from './douyin-resolver.js';
import { randomUUID } from 'node:crypto';
import { exportAllProfiles } from '../export_profiles.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const fingerprintGenerator = new FingerprintGenerator({
    browsers: [{ name: 'chrome', minVersion: 110 }],
    operatingSystems: ['windows'],
    devices: ['desktop'],
});

const app = express();
const PORT = 3010;

let lastTime = Date.now();
setInterval(() => {
    const lag = Date.now() - lastTime - 1000;
    if (lag > 200) {
        console.log(`[EventLoopLag] WARNING: Event loop blocked for ${lag}ms`);
    }
    lastTime = Date.now();
}, 1000);

app.use(cors());
app.use(express.json());

// Catch unhandled exceptions and promise rejections to prevent Playwright abrupt closures from crashing the server
process.on('uncaughtException', (err) => {
    console.error('[System] Uncaught Exception:', err);
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('[System] Unhandled Rejection at:', promise, 'reason:', reason);
});

// When running inside Electron, APP_DATA_DIR is set to app.getPath('userData')
// This ensures data survives app updates (stored in %APPDATA%\TikTok Automation)
const APP_DATA_DIR = process.env.APP_DATA_DIR;
const BASE_DIR = APP_DATA_DIR || path.join(__dirname, '..');

const DB_DIR = path.join(BASE_DIR, 'data');
const DB_PATH = path.join(DB_DIR, 'tiktok.db');
const OLD_DB_PATH = path.join(DB_DIR, 'db.json');
const PROFILES_DIR = path.join(BASE_DIR, 'profiles');
const UPLOADS_DIR = path.join(BASE_DIR, 'uploads');
const EXTENSIONS_DIR = APP_DATA_DIR
    ? path.join(__dirname, '..', 'extensions')   // extensions shipped with app
    : path.join(__dirname, '..', 'extensions');
const DUMMY_VIDEOS_DIR = path.join(BASE_DIR, 'dummy_videos');
const CLIPBOARD_INBOX_DIR = path.join(UPLOADS_DIR, '_inbox');

// Ensure directories exist
if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });
if (!fs.existsSync(PROFILES_DIR)) fs.mkdirSync(PROFILES_DIR, { recursive: true });
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
if (!fs.existsSync(path.join(__dirname, '..', 'extensions'))) fs.mkdirSync(path.join(__dirname, '..', 'extensions'), { recursive: true });
if (!fs.existsSync(DUMMY_VIDEOS_DIR)) fs.mkdirSync(DUMMY_VIDEOS_DIR, { recursive: true });
if (!fs.existsSync(CLIPBOARD_INBOX_DIR)) fs.mkdirSync(CLIPBOARD_INBOX_DIR, { recursive: true });

// Init SQLite DB
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 10000');

// Create tables
db.exec(`
    CREATE TABLE IF NOT EXISTS profiles (
        id TEXT PRIMARY KEY,
        name TEXT UNIQUE,
        status TEXT DEFAULT 'idle',
        video_folder TEXT,
        proxy TEXT,
        use_proxy INTEGER DEFAULT 1,
        is_scheduled INTEGER DEFAULT 0,
        last_run TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS config (
        key TEXT PRIMARY KEY,
        value TEXT
    );
    CREATE TABLE IF NOT EXISTS profile_schedules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        profile_id TEXT,
        time TEXT,
        FOREIGN KEY(profile_id) REFERENCES profiles(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS video_queue (
        id TEXT PRIMARY KEY,
        source_url TEXT NOT NULL,
        device_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        file_path TEXT,
        error TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
`);

// Migration: Add proxy column if not exists
try {
    const tableInfo = db.prepare("PRAGMA table_info(profiles)").all();
    const hasProxy = tableInfo.some(col => col.name === 'proxy');
    if (!hasProxy) {
        db.exec("ALTER TABLE profiles ADD COLUMN proxy TEXT;");
        console.log('Added proxy column to profiles table');
    }
} catch (err) {
    console.error('Migration error (proxy column):', err);
}

// Migration: Add use_proxy column if not exists
try {
    const tableInfo = db.prepare("PRAGMA table_info(profiles)").all();
    const hasUseProxy = tableInfo.some(col => col.name === 'use_proxy');
    if (!hasUseProxy) {
        db.exec("ALTER TABLE profiles ADD COLUMN use_proxy INTEGER DEFAULT 1;");
        db.prepare("UPDATE profiles SET use_proxy = 1 WHERE use_proxy IS NULL").run();
        console.log('Added use_proxy column to profiles table with default 1');
    }
} catch (err) {
    console.error('Migration error (use_proxy column):', err);
}

// Migration: Add is_scheduled column if not exists
try {
    const tableInfo = db.prepare("PRAGMA table_info(profiles)").all();
    const hasScheduled = tableInfo.some(col => col.name === 'is_scheduled');
    if (!hasScheduled) {
        db.exec("ALTER TABLE profiles ADD COLUMN is_scheduled INTEGER DEFAULT 0;");
        console.log('Added is_scheduled column to profiles table');
    }
} catch (err) {
    console.error('Migration error (is_scheduled column):', err);
}

initGroupSchema(db);

// Migration: Add group_id column to profiles if not exists
try {
    const tableInfo = db.prepare('PRAGMA table_info(profiles)').all();
    const hasGroupId = tableInfo.some((col) => col.name === 'group_id');
    if (!hasGroupId) {
        db.exec('ALTER TABLE profiles ADD COLUMN group_id TEXT;');
        console.log('Added group_id column to profiles table');
    }
} catch (err) {
    console.error('Migration error (group_id column):', err);
}

// Migration: set_music — khi bật mới chạy Edit video + chọn nhạc khi upload
try {
    const tableInfo = db.prepare('PRAGMA table_info(profiles)').all();
    const hasSetMusic = tableInfo.some((col) => col.name === 'set_music');
    if (!hasSetMusic) {
        db.exec('ALTER TABLE profiles ADD COLUMN set_music INTEGER DEFAULT 0;');
        db.prepare('UPDATE profiles SET set_music = 1').run();
        console.log('Added set_music column to profiles (existing rows default to on)');
    }
} catch (err) {
    console.error('Migration error (set_music column):', err);
}

// Migration: auto_increment_schedule — Lên lịch nối tiếp (+5 phút mỗi video)
try {
    const tableInfo = db.prepare('PRAGMA table_info(profiles)').all();
    const hasAutoIncrement = tableInfo.some((col) => col.name === 'auto_increment_schedule');
    if (!hasAutoIncrement) {
        db.exec('ALTER TABLE profiles ADD COLUMN auto_increment_schedule INTEGER DEFAULT 0;');
        console.log('Added auto_increment_schedule column to profiles table');
    }
} catch (err) {
    console.error('Migration error (auto_increment_schedule column):', err);
}

// Migration: upload_count — Số lượng video upload mỗi lần
try {
    const tableInfo = db.prepare('PRAGMA table_info(profiles)').all();
    const hasUploadCount = tableInfo.some((col) => col.name === 'upload_count');
    if (!hasUploadCount) {
        db.exec('ALTER TABLE profiles ADD COLUMN upload_count INTEGER DEFAULT 1;');
        console.log('Added upload_count column to profiles table');
    }
} catch (err) {
    console.error('Migration error (upload_count column):', err);
}
// Migration: channel_ids — Danh sách ID channel quản lý (cách nhau bằng dấu ,)
try {
    const tableInfo = db.prepare('PRAGMA table_info(profiles)').all();
    const hasChannelIds = tableInfo.some((col) => col.name === 'channel_ids');
    if (!hasChannelIds) {
        db.exec('ALTER TABLE profiles ADD COLUMN channel_ids TEXT;');
        console.log('Added channel_ids column to profiles table');
    }
} catch (err) {
    console.error('Migration error (channel_ids column):', err);
}

// Migration: needs_render — Xác định profile này có cần render video bypass không
try {
    const tableInfo = db.prepare('PRAGMA table_info(profiles)').all();
    const hasNeedsRender = tableInfo.some((col) => col.name === 'needs_render');
    if (!hasNeedsRender) {
        db.exec('ALTER TABLE profiles ADD COLUMN needs_render INTEGER DEFAULT 1;');
        console.log('Added needs_render column to profiles table');
    }
} catch (err) {
    console.error('Migration error (needs_render column):', err);
}

// Migration: render_concat_video — Xác định profile này có nối video render thay vì bypass render không
try {
    const tableInfo = db.prepare('PRAGMA table_info(profiles)').all();
    const hasRenderConcatVideo = tableInfo.some((col) => col.name === 'render_concat_video');
    if (!hasRenderConcatVideo) {
        db.exec('ALTER TABLE profiles ADD COLUMN render_concat_video INTEGER DEFAULT 0;');
        console.log('Added render_concat_video column to profiles table');
    }
} catch (err) {
    console.error('Migration error (render_concat_video column):', err);
}

// Migration: remove_title — Xác định profile này có xóa tiêu đề mặc định khi upload không
try {
    const tableInfo = db.prepare('PRAGMA table_info(profiles)').all();
    const hasRemoveTitle = tableInfo.some((col) => col.name === 'remove_title');
    if (!hasRemoveTitle) {
        db.exec('ALTER TABLE profiles ADD COLUMN remove_title INTEGER DEFAULT 1;');
        console.log('Added remove_title column to profiles table with default 1');
    }
} catch (err) {
    console.error('Migration error (remove_title column):', err);
}

// Migration: render_video_long — Xác định profile này có xử lý video dài không
try {
    const tableInfo = db.prepare('PRAGMA table_info(profiles)').all();
    const hasRenderVideoLong = tableInfo.some((col) => col.name === 'render_video_long');
    if (!hasRenderVideoLong) {
        db.exec('ALTER TABLE profiles ADD COLUMN render_video_long INTEGER DEFAULT 0;');
        console.log('Added render_video_long column to profiles table');
    }
} catch (err) {
    console.error('Migration error (render_video_long column):', err);
}

// Migration: need_content_check — Xác định profile này có cần check content không
try {
    const tableInfo = db.prepare('PRAGMA table_info(profiles)').all();
    const hasNeedContentCheck = tableInfo.some((col) => col.name === 'need_content_check');
    if (!hasNeedContentCheck) {
        db.exec('ALTER TABLE profiles ADD COLUMN need_content_check INTEGER DEFAULT 1;');
        console.log('Added need_content_check column to profiles table with default 1');
    }
} catch (err) {
    console.error('Migration error (need_content_check column):', err);
}

// Migration: account_id, pass, email, pass_email — CSV import fields
const csvImportFields = [
    { name: 'account_id', type: 'TEXT' },
    { name: 'pass', type: 'TEXT' },
    { name: 'email', type: 'TEXT' },
    { name: 'pass_email', type: 'TEXT' },
];
for (const field of csvImportFields) {
    try {
        const tableInfo = db.prepare('PRAGMA table_info(profiles)').all();
        const hasField = tableInfo.some((col) => col.name === field.name);
        if (!hasField) {
            db.exec(`ALTER TABLE profiles ADD COLUMN ${field.name} ${field.type};`);
            console.log(`Added ${field.name} column to profiles table`);
        }
    } catch (err) {
        console.error(`Migration error (${field.name} column):`, err);
    }
}

// Migration: fingerprint & use_fingerprint
try {
    const tableInfo = db.prepare('PRAGMA table_info(profiles)').all();
    const hasFingerprint = tableInfo.some((col) => col.name === 'fingerprint');
    if (!hasFingerprint) {
        db.exec('ALTER TABLE profiles ADD COLUMN fingerprint TEXT;');
        console.log('Added fingerprint column to profiles table');
    }
    const hasUseFingerprint = tableInfo.some((col) => col.name === 'use_fingerprint');
    if (!hasUseFingerprint) {
        db.exec('ALTER TABLE profiles ADD COLUMN use_fingerprint INTEGER DEFAULT 1;');
        console.log('Added use_fingerprint column to profiles table');
    }
    const hasUsePatchright = tableInfo.some((col) => col.name === 'use_patchright');
    if (!hasUsePatchright) {
        db.exec('ALTER TABLE profiles ADD COLUMN use_patchright INTEGER DEFAULT 0;');
        console.log('Added use_patchright column to profiles table');
    }
    const hasKernelPath = tableInfo.some((col) => col.name === 'kernel_path');
    if (!hasKernelPath) {
        db.exec('ALTER TABLE profiles ADD COLUMN kernel_path TEXT;');
        console.log('Added kernel_path column to profiles table');
    }
} catch (err) {
    console.error('Migration error (fingerprint columns):', err);
}

function getOrGenerateFingerprint(profileId) {
    const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
    if (!profile) return null;

    if (profile.use_fingerprint === 0) {
        return null;
    }

    if (profile.fingerprint) {
        try {
            return JSON.parse(profile.fingerprint);
        } catch (e) {
            console.error(`Error parsing fingerprint JSON for profile ${profileId}:`, e);
        }
    }

    // Generate new fingerprint
    const generated = fingerprintGenerator.getFingerprint();
    db.prepare('UPDATE profiles SET fingerprint = ? WHERE id = ?').run(JSON.stringify(generated), profileId);
    console.log(`[${profile.name}] Generated and saved new fingerprint`);
    return generated;
}

async function applyProfileFingerprint(browserContext, profile) {
    try {
        if (!profile || profile.use_fingerprint === 0) return;
        const fpData = getOrGenerateFingerprint(profile.id);
        if (!fpData) return;

        // Custom-kernel profiles: the kernel owns the fingerprint, so do NOT layer JS
        // overrides on top. Align the stored fingerprint to the kernel's Chrome version
        // (a generator UA of Chrome 121 on a 157 kernel is a giveaway), validate, persist.
        const kernelExe = resolveKernelExecutable(profile.kernel_path);
        if (kernelExe) {
            const kernelVersion = readKernelVersion(kernelExe);
            const aligned = alignToKernel(fpData, kernelVersion);
            const { errors, warnings } = validateFingerprint(aligned, { kernelVersion });
            if (JSON.stringify(aligned) !== JSON.stringify(fpData)) {
                db.prepare('UPDATE profiles SET fingerprint = ? WHERE id = ?').run(JSON.stringify(aligned), profile.id);
            }
            for (const e of errors) console.error(`[${profile.name}] Fingerprint ERROR: ${e}`);
            for (const w of warnings) console.warn(`[${profile.name}] Fingerprint warning: ${w}`);
            console.log(`[${profile.name}] Kernel profile (${kernelVersion || 'unknown version'}): JS fingerprint injection skipped`);
            return;
        }

        const fp = fpData.fingerprint || fpData;
        const userAgent = fp.navigator?.userAgent;
        const hardwareConcurrency = fp.navigator?.hardwareConcurrency || 8;
        const deviceMemory = fp.navigator?.deviceMemory || 8;
        const videoCard = fp.videoCard || { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)' };

        // Inject lightweight stealth & unique hardware fingerprint without touching network/headers/codecs
        await browserContext.addInitScript(({ ua, concurrency, memory, gpu }) => {
            // Remove Playwright / Chrome automation flag
            Object.defineProperty(navigator, 'webdriver', { get: () => undefined });

            // Override hardware concurrency & memory
            if (concurrency) Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => concurrency });
            if (memory) Object.defineProperty(navigator, 'deviceMemory', { get: () => memory });
            Object.defineProperty(navigator, 'platform', { get: () => 'Win32' });

            // Override WebGL Vendor & Renderer for unique GPU fingerprint per profile
            try {
                const getParameterFn = WebGLRenderingContext.prototype.getParameter;
                WebGLRenderingContext.prototype.getParameter = function (parameter) {
                    if (parameter === 37445) return gpu.vendor || 'Google Inc. (NVIDIA)';
                    if (parameter === 37446) return gpu.renderer || 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060)';
                    return getParameterFn.apply(this, arguments);
                };
                if (typeof WebGL2RenderingContext !== 'undefined') {
                    const getParameter2Fn = WebGL2RenderingContext.prototype.getParameter;
                    WebGL2RenderingContext.prototype.getParameter = function (parameter) {
                        if (parameter === 37445) return gpu.vendor || 'Google Inc. (NVIDIA)';
                        if (parameter === 37446) return gpu.renderer || 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060)';
                        return getParameter2Fn.apply(this, arguments);
                    };
                }
            } catch (e) {}
        }, {
            ua: userAgent,
            concurrency: hardwareConcurrency,
            memory: deviceMemory,
            gpu: videoCard
        });

        console.log(`[${profile.name}] Applied lightweight fingerprint successfully (GPU: ${videoCard.renderer ? videoCard.renderer.split(' ')[0] : 'Standard'})`);
    } catch (err) {
        console.error(`[${profile?.name || 'Profile'}] Failed to apply fingerprint:`, err);
    }
}

// Migration: avatar_image — path to avatar image file for profile
try {
    const tableInfo = db.prepare('PRAGMA table_info(profiles)').all();
    const hasAvatarImage = tableInfo.some((col) => col.name === 'avatar_image');
    if (!hasAvatarImage) {
        db.exec('ALTER TABLE profiles ADD COLUMN avatar_image TEXT;');
        console.log('Added avatar_image column to profiles table');
    }
} catch (err) {
    console.error('Migration error (avatar_image column):', err);
}

// Migration: music_search — search term for adding favorite music
try {
    const tableInfo = db.prepare('PRAGMA table_info(profiles)').all();
    const hasMusicSearch = tableInfo.some((col) => col.name === 'music_search');
    if (!hasMusicSearch) {
        db.exec('ALTER TABLE profiles ADD COLUMN music_search TEXT;');
        console.log('Added music_search column to profiles table');
    }
} catch (err) {
    console.error('Migration error (music_search column):', err);
}

// Migration: cookies — JSON cookie array for cookie-based login
try {
    const tableInfo = db.prepare('PRAGMA table_info(profiles)').all();
    const hasCookies = tableInfo.some((col) => col.name === 'cookies');
    if (!hasCookies) {
        db.exec('ALTER TABLE profiles ADD COLUMN cookies TEXT;');
        console.log('Added cookies column to profiles table');
    }
} catch (err) {
    console.error('Migration error (cookies column):', err);
}

// Migration: schedule_interval — Khoảng cách thời gian lên lịch (5 hoặc 10 phút, mặc định 5)
try {
    const tableInfo = db.prepare('PRAGMA table_info(profiles)').all();
    const hasScheduleInterval = tableInfo.some((col) => col.name === 'schedule_interval');
    if (!hasScheduleInterval) {
        db.exec('ALTER TABLE profiles ADD COLUMN schedule_interval INTEGER DEFAULT 5;');
        console.log('Added schedule_interval column to profiles table');
    }
} catch (err) {
    console.error('Migration error (schedule_interval column):', err);
}

// Migration from db.json
if (fs.existsSync(OLD_DB_PATH)) {
    try {
        const oldData = JSON.parse(fs.readFileSync(OLD_DB_PATH, 'utf-8'));
        if (oldData.profiles) {
            const insertProfile = db.prepare('INSERT OR IGNORE INTO profiles (id, name, status) VALUES (?, ?, ?)');
            for (const p of oldData.profiles) {
                insertProfile.run(p.id, p.name, p.status || 'idle');
            }
        }
        if (oldData.config) {
            const insertConfig = db.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)');
            Object.entries(oldData.config).forEach(([k, v]) => {
                insertConfig.run(k, String(v));
            });
        }
        // Rename old DB to avoid repeat migration
        fs.renameSync(OLD_DB_PATH, OLD_DB_PATH + '.bak');
        console.log('Migrated data from db.json to SQLite');
    } catch (err) {
        console.error('Migration error:', err);
    }
}

// Default config if missing
const getConfig = (key, defaultValue) => {
    const row = db.prepare('SELECT value FROM config WHERE key = ?').get(key);
    return row ? row.value : defaultValue;
};
const setConfig = (key, value) => {
    db.prepare('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)').run(key, String(value));
};

if (!getConfig('videoFolder', null)) setConfig('videoFolder', UPLOADS_DIR);
if (!getConfig('maxConcurrency', null)) setConfig('maxConcurrency', '2');

// Clipboard queue: API key required for mobile app to call POST /api/clipboard/enqueue
if (!getConfig('clipboardApiKey', null)) setConfig('clipboardApiKey', randomUUID());
if (!getConfig('clipboardQueueConcurrency', null)) setConfig('clipboardQueueConcurrency', '2');
console.log(`[Clipboard Queue] x-api-key for mobile app: ${getConfig('clipboardApiKey')}`);

// Cleanup: Reset any stuck profiles to "idle" on startup
db.prepare("UPDATE profiles SET status = 'idle' WHERE status IN ('uploading', 'logging_in', 'changing_avatar', 'adding_favorite_music')").run();
console.log('Reset stuck profiles (uploading, logging_in, changing_avatar, adding_favorite_music) to idle');

function normalizeGroupId(value) {
    if (value === undefined) return undefined;
    if (value === null) return null;
    const s = typeof value === 'string' ? value : String(value);
    const trimmed = s.trim();
    return trimmed.length === 0 ? null : trimmed;
}

function parseProxy(proxyStr) {
    if (!proxyStr) return null;
    let server, username, password;

    // Remove protocol first if present
    let raw = proxyStr;
    const protocolMatch = proxyStr.match(/^(\w+):\/\//);
    let protocol = 'http';
    if (protocolMatch) {
        protocol = protocolMatch[1];
        raw = proxyStr.slice(protocolMatch[0].length);
    }

    // Handle user:pass@host:port
    if (raw.includes('@')) {
        const [auth, hostPort] = raw.split('@');
        const [user, pass] = auth.split(':');
        username = user;
        password = pass;
        server = `${protocol}://${hostPort}`;
    }
    // Handle host:port:user:pass
    else if (raw.split(':').length === 4) {
        const parts = raw.split(':');
        server = `${protocol}://${parts[0]}:${parts[1]}`;
        username = parts[2];
        password = parts[3];
    }
    // Handle host:port or protocol://host:port
    else {
        server = proxyStr.includes('://') ? proxyStr : `http://${proxyStr}`;
    }

    // Strip trailing slash if present to avoid Chromium proxy authentication issues
    if (server && server.endsWith('/')) {
        server = server.slice(0, -1);
    }

    return { server, username, password };
}

// Proxy pool for yt-dlp, drawn from the profiles table. Douyin rate-limits by IP
// (a burst of ~200 downloads from one address gets every later request 403'd for
// hours), so after the direct attempt fails we retry through a random profile proxy.
function proxyConfigToUrl(cfg) {
    if (!cfg || !cfg.server) return null;
    try {
        const u = new URL(cfg.server);
        // Only real host:port entries — the proxy column occasionally holds junk
        // (e.g. a pasted file path) that parseProxy happily prefixes with http://.
        if (!/^(https?|socks5?):$/.test(u.protocol) || !u.port || u.pathname !== '/' || !/^[\w.-]+$/.test(u.hostname)) return null;
        if (cfg.username) u.username = cfg.username;
        if (cfg.password) u.password = cfg.password;
        return u.toString().replace(/\/$/, '');
    } catch (e) {
        return null;
    }
}

// Proxies that failed at the transport level (dead host, 407, timeout) are benched
// for a while so retries don't keep landing on them — roughly half the pool is dead
// at any given time.
const ytDlpProxyBenchedUntil = new Map(); // proxyUrl -> timestamp
const YTDLP_PROXY_BENCH_MS = 30 * 60 * 1000;

function getYtDlpProxyPool() {
    const rows = db.prepare("SELECT DISTINCT proxy FROM profiles WHERE proxy IS NOT NULL AND proxy != '' AND use_proxy != 0").all();
    const urls = rows.map(r => proxyConfigToUrl(parseProxy(r.proxy))).filter(Boolean);
    const now = Date.now();
    return [...new Set(urls)].filter(u => (ytDlpProxyBenchedUntil.get(u) || 0) < now);
}

function isProxyTransportError(message) {
    return /curl: \((7|28|35|56)\)|CONNECT tunnel failed|response 407|Connection was reset|Connection timed out|ProxyError/i.test(String(message));
}

function benchYtDlpProxy(proxyUrl) {
    ytDlpProxyBenchedUntil.set(proxyUrl, Date.now() + YTDLP_PROXY_BENCH_MS);
}

function pickRandom(arr) {
    return arr.length ? arr[Math.floor(Math.random() * arr.length)] : null;
}

async function injectProfileCookies(browser, profile) {
    if (profile.cookies && profile.cookies.trim()) {
        try {
            let cookies;
            try {
                cookies = JSON.parse(profile.cookies);
            } catch (jsonErr) {
                // Try parsing raw cookie string format (name1=value1; name2=value2)
                cookies = profile.cookies.split(';').map(part => {
                    const equalIdx = part.indexOf('=');
                    if (equalIdx === -1) return null;
                    const name = part.substring(0, equalIdx).trim();
                    const value = part.substring(equalIdx + 1).trim();
                    if (!name) return null;
                    return {
                        name,
                        value,
                        domain: '.tiktok.com',
                        path: '/'
                    };
                }).filter(Boolean);
            }
            if (Array.isArray(cookies) && cookies.length > 0) {
                const cleanedCookies = cookies.map(c => {
                    const clean = { ...c };
                    if (typeof clean.expires === 'number') {
                        clean.expires = Math.round(clean.expires);
                    }
                    if (clean.sameSite && !['Lax', 'Strict', 'None'].includes(clean.sameSite)) {
                        delete clean.sameSite;
                    }
                    return clean;
                });
                await browser.addCookies(cleanedCookies);
                console.log(`[${profile.name}] Automatically injected ${cleanedCookies.length} cookies into browser context`);
            }
        } catch (e) {
            console.error(`[${profile.name}] Failed to inject cookies:`, e.message);
        }
    }
}

// API Routes
// Export only the selected profiles to the tiktok-at JSON format.
// Body: { profileIds: string[] } — at least one id is required.
app.post('/api/profiles/export-cookies-json', async (req, res) => {
    try {
        const profileIds = Array.isArray(req.body?.profileIds) ? req.body.profileIds.filter((id) => typeof id === 'string') : [];
        if (profileIds.length === 0) {
            return res.status(400).json({ error: 'Vui lòng chọn ít nhất 1 profile để xuất' });
        }
        const exportList = await exportAllProfiles(undefined, { profileIds });
        if (exportList.length === 0) {
            return res.status(400).json({ error: 'Không tìm thấy profile nào phù hợp' });
        }
        const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const filename = `tiktok_profiles_export_${exportList.length}profiles_${dateStr}.json`;

        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.send(JSON.stringify(exportList, null, 2));
    } catch (err) {
        console.error('Export profiles json error:', err);
        res.status(500).json({ error: err.message });
    }
});

// Read a profile's cookies from its browser profile on disk: open it, load tiktok.com,
// collect the cookies and close it again. Used only when the DB has no cookies stored.
async function readCookiesFromBrowserProfile(profile) {
    const userDataDir = path.join(PROFILES_DIR, profile.name);
    const browserOptions = buildBrowserLaunchOptions(profile, {
        parseProxy,
        log: (msg) => console.log(`[${profile.name}] ${msg}`)
    });
    // Cookies are read from the profile's on-disk storage, so run headless: no window pops up.
    browserOptions.headless = true;
    const context = await launchProfileBrowser(userDataDir, profile, browserOptions);
    try {
        await applyProfileFingerprint(context, profile);
        const page = await context.newPage();
        await page.goto('https://www.tiktok.com', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => null);
        await page.waitForTimeout(3000);
        return await context.cookies();
    } finally {
        await context.close().catch(() => {});
    }
}

// Export the selected profiles to the same JSON format the import accepts (version 3).
// Body: { profileIds: string[] } — at least one id is required.
app.post('/api/profiles/export-import-json', async (req, res) => {
    try {
        const profileIds = Array.isArray(req.body?.profileIds) ? req.body.profileIds.filter((id) => typeof id === 'string') : [];
        if (profileIds.length === 0) {
            return res.status(400).json({ error: 'Vui lòng chọn ít nhất 1 profile để xuất' });
        }
        const isBusy = (row) => runningProfiles.has(row.id) || processingProfiles.has(row.id) || manualBrowsers.has(row.id) || avatarChangingProfiles.has(row.id);

        const { data, stats } = await buildProfilesJsonExport({
            db,
            profileIds,
            isBusy,
            readBrowserCookies: readCookiesFromBrowserProfile,
            log: (msg) => console.log(`[export-json] ${msg}`),
        });

        if (data.profiles.length === 0) {
            return res.status(400).json({ error: 'Không tìm thấy profile nào để xuất' });
        }

        const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const filename = `tiktok-profiles-export-${data.profiles.length}profiles-${dateStr}.json`;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Export-Stats');
        res.setHeader('X-Export-Stats', encodeURIComponent(JSON.stringify(stats)));
        res.send(JSON.stringify(data, null, 2));
    } catch (err) {
        console.error('Export import-json error:', err);
        res.status(500).json({ error: `Xuất JSON thất bại: ${err.message}` });
    }
});

app.get('/api/profiles', (req, res) => {
    const profiles = db
        .prepare(
            `
            SELECT
                p.*,
                g.name AS group_name,
                (SELECT group_concat(time) FROM profile_schedules WHERE profile_id = p.id) as schedules
            FROM profiles p
            LEFT JOIN groups g ON g.id = p.group_id
            ORDER BY p.created_at DESC
        `
        )
        .all();
    res.json(profiles.map(p => ({
        ...p,
        schedules: p.schedules ? p.schedules.split(',') : []
    })));
});

app.post('/api/check-music', (req, res) => {
    const { profileId, txtFilePath } = req.body;
    if (!profileId || !txtFilePath) {
        return res.status(400).json({ error: 'profileId and txtFilePath are required' });
    }

    try {
        const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
        if (!profile) {
            return res.status(404).json({ error: 'Profile not found in database' });
        }
        
        // Use Transfer-Encoding: chunked for streaming
        res.setHeader('Content-Type', 'application/x-ndjson');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');

        const checkerScript = path.join(__dirname, 'check_music_automation.mjs');
        const startMsg = `[Music Check] Starting check for profile ${profile.name} (ID: ${profileId}) using ${txtFilePath}`;
        console.log(startMsg);
        res.write(JSON.stringify({ type: 'log', message: startMsg }) + '\n');
        
        const child = spawn('node', [checkerScript, profile.name, txtFilePath]);
        
        let output = '';
        child.stdout.on('data', (data) => {
            const text = data.toString();
            output += text;
            
            // Send each line as a log event
            text.split('\n').forEach(line => {
                if (line.trim() && !line.includes('JSON_RESULT:')) {
                    console.log(`[Music Check ${profileId}] ${line.trim()}`);
                    res.write(JSON.stringify({ type: 'log', message: line.trim() }) + '\n');
                }
            });
        });
        
        child.stderr.on('data', (data) => {
            const text = data.toString().trim();
            if (text) {
                console.error(`[Music Check ERR ${profileId}] ${text}`);
                res.write(JSON.stringify({ type: 'log', message: `ERROR: ${text}` }) + '\n');
            }
        });

        child.on('close', (code) => {
            console.log(`[Music Check ${profileId}] exited with code ${code}`);
            try {
                // Find JSON_RESULT
                const lines = output.split('\n');
                const jsonLine = lines.find(l => l.includes('JSON_RESULT:'));
                if (jsonLine) {
                    const resultJson = jsonLine.split('JSON_RESULT:')[1].trim();
                    const results = JSON.parse(resultJson);
                    res.write(JSON.stringify({ type: 'done', success: true, results }) + '\n');
                } else {
                    res.write(JSON.stringify({ type: 'done', success: false, error: 'Could not find JSON result in script output' }) + '\n');
                }
            } catch (err) {
                res.write(JSON.stringify({ type: 'done', success: false, error: 'Failed to parse results', details: err.message }) + '\n');
            }
            res.end();
        });

    } catch (err) {
        if (!res.headersSent) {
            return res.status(500).json({ error: 'Failed to start checker', details: err.message });
        } else {
            res.write(JSON.stringify({ type: 'done', success: false, error: 'Failed to start checker', details: err.message }) + '\n');
            res.end();
        }
    }
});

app.post('/api/profiles', (req, res) => {
    const { name, group_id, video_folder, channel_ids, need_content_check, render_video_long, set_music, render_concat_video } = req.body;

    try {
        const id = Date.now().toString();
        const profile = createProfileRecord(db, {
            id,
            name,
            group_id,
            video_folder,
            channel_ids,
            need_content_check,
            render_video_long,
            set_music,
            render_concat_video
        });
        res.json(profile);
    } catch (err) {
        res.status(err.status || 400).json({
            error: err.message || 'Profile already exists or database error'
        });
    }
});

// CSV Import: parse CSV text and create profiles + groups
function parseCSVLine(line) {
    const result = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') {
            if (inQuotes && i + 1 < line.length && line[i + 1] === '"') {
                current += '"';
                i++;
            } else {
                inQuotes = !inQuotes;
            }
        } else if (ch === ',' && !inQuotes) {
            result.push(current.trim());
            current = '';
        } else {
            current += ch;
        }
    }
    result.push(current.trim());
    return result;
}

function parseCSV(csvText) {
    const lines = csvText.split(/\r?\n/).filter((line) => line.trim() !== '');
    if (lines.length === 0) return { headers: [], rows: [] };

    const headers = parseCSVLine(lines[0]).map((h) => h.toLowerCase().replace(/\s+/g, '_'));
    const rows = [];
    for (let i = 1; i < lines.length; i++) {
        const values = parseCSVLine(lines[i]);
        if (values.length === 0 || values.every((v) => v === '')) continue;
        const row = {};
        headers.forEach((h, idx) => {
            row[h] = values[idx] !== undefined ? values[idx] : '';
        });
        rows.push(row);
    }
    return { headers, rows };
}

function findOrCreateGroupByName(db, groupName) {
    if (!groupName || groupName.trim() === '') return null;

    const trimmed = groupName.trim();
    const existing = db.prepare('SELECT id FROM groups WHERE LOWER(name) = LOWER(?)').get(trimmed);
    if (existing) return existing.id;

    const id = Date.now().toString() + '_' + Math.random().toString(36).slice(2, 8);
    try {
        db.prepare('INSERT INTO groups (id, name) VALUES (?, ?)').run(id, trimmed);
        return id;
    } catch (e) {
        // Race condition: another import may have created it
        const retry = db.prepare('SELECT id FROM groups WHERE LOWER(name) = LOWER(?)').get(trimmed);
        return retry ? retry.id : null;
    }
}

app.post('/api/profiles/import-csv', (req, res) => {
    const { csvText } = req.body;
    if (!csvText || typeof csvText !== 'string') {
        return res.status(400).json({ error: 'csvText is required' });
    }

    try {
        const { headers, rows } = parseCSV(csvText);
        if (rows.length === 0) {
            return res.status(400).json({ error: 'CSV file has no data rows' });
        }

        const results = { imported: 0, skipped: 0, errors: [] };

        const insertProfile = db.prepare(`
            INSERT INTO profiles (id, name, status, is_scheduled, auto_increment_schedule, schedule_interval,
                group_id, video_folder, set_music, upload_count, needs_render, remove_title,
                need_content_check, use_proxy, account_id, pass, email, pass_email, cookies, music_search, proxy)
            VALUES (?, ?, 'idle', 0, 1, 10, ?, ?, 1, 1, 1, 1, 0, 0, ?, ?, ?, ?, ?, ?, ?)
        `);

        const existingNames = new Set(
            db.prepare('SELECT name FROM profiles').all().map((r) => r.name.toLowerCase())
        );

        for (const row of rows) {
            const profileName = (row.profile_name || row.name || '').trim();
            if (!profileName) {
                results.errors.push('Row skipped: empty profile_name');
                results.skipped++;
                continue;
            }

            if (existingNames.has(profileName.toLowerCase())) {
                results.errors.push(`"${profileName}": profile name already exists`);
                results.skipped++;
                continue;
            }

            const groupName = (row.group_name || row.group || '').trim();
            let groupId = null;
            if (groupName) {
                groupId = findOrCreateGroupByName(db, groupName);
            }

            let accountId = (row.account_id || '').trim() || null;
            let pass = (row.pass || row.password || '').trim() || null;
            let email = (row.email || '').trim() || null;
            let passEmail = (row.pass_email || row.pass_email_password || '').trim() || null;
            let cookies = (row.cookies || '').trim() || null;
            let musicSearch = (row.music_search || row.favorite_music || row.music || '').trim() || null;
            let proxy = (row.proxy || row.proxy_server || '').trim() || null;

            if (accountId && accountId.includes('|') && !pass && !email && !passEmail) {
                const parts = accountId.split('|');
                accountId = parts[0] ? parts[0].trim() : null;
                pass = parts[1] ? parts[1].trim() : null;
                email = parts[2] ? parts[2].trim() : null;
                passEmail = parts[3] ? parts[3].trim() : null;
            }

            const id = Date.now().toString() + '_' + Math.random().toString(36).slice(2, 8);

            const videoFolder = groupName
                ? path.join(UPLOADS_DIR, groupName, profileName)
                : path.join(UPLOADS_DIR, profileName);

            try {
                if (videoFolder) {
                    fs.mkdirSync(videoFolder, { recursive: true });
                }
                insertProfile.run(id, profileName, groupId, videoFolder, accountId, pass, email, passEmail, cookies, musicSearch, proxy);
                existingNames.add(profileName.toLowerCase());
                results.imported++;
            } catch (e) {
                results.errors.push(`"${profileName}": ${e.message}`);
                results.skipped++;
            }
        }

        res.json(results);
    } catch (err) {
        console.error('CSV import error:', err);
        res.status(500).json({ error: `Failed to import CSV: ${err.message}` });
    }
});

// Import profiles from the JSON export format (version 3, incl. cookies).
// Body: { jsonText: string } — see backend/profile-json-import.js for the mapping.
app.post('/api/profiles/import-json', (req, res) => {
    const { jsonText } = req.body;
    if (!jsonText || typeof jsonText !== 'string') {
        return res.status(400).json({ error: 'jsonText is required' });
    }

    try {
        const data = parseProfilesJson(jsonText);
        if (data.profiles.length === 0) {
            return res.status(400).json({ error: 'File JSON không có profile nào' });
        }
        res.json(importProfilesJson(db, data, UPLOADS_DIR));
    } catch (err) {
        if (err.message.startsWith('File JSON')) {
            return res.status(400).json({ error: err.message });
        }
        console.error('JSON import error:', err);
        res.status(500).json({ error: `Failed to import JSON: ${err.message}` });
    }
});

app.post('/api/profiles/import-folder', (req, res) => {
    const { folderPath } = req.body;
    if (!folderPath || typeof folderPath !== 'string') {
        return res.status(400).json({ error: 'folderPath is required' });
    }

    try {
        const resolvedPath = path.resolve(folderPath);
        if (!fs.existsSync(resolvedPath)) {
            return res.status(400).json({ error: 'Folder path does not exist' });
        }
        const stats = fs.statSync(resolvedPath);
        if (!stats.isDirectory()) {
            return res.status(400).json({ error: 'Path is not a directory' });
        }

        const configPath = path.join(resolvedPath, 'config.json');
        if (!fs.existsSync(configPath)) {
            return res.status(400).json({ error: 'config.json not found in the directory' });
        }

        const configContent = fs.readFileSync(configPath, 'utf8');
        let configData;
        try {
            configData = JSON.parse(configContent);
        } catch (parseErr) {
            return res.status(400).json({ error: 'Failed to parse config.json as JSON' });
        }

        const accounts = configData.accounts;
        if (!Array.isArray(accounts)) {
            return res.status(400).json({ error: 'accounts list not found in config.json' });
        }

        const results = { imported: 0, skipped: 0, errors: [] };

        const insertProfile = db.prepare(`
            INSERT INTO profiles (id, name, status, is_scheduled, auto_increment_schedule,
                group_id, video_folder, set_music, upload_count, needs_render, remove_title,
                need_content_check, account_id, pass, email, pass_email, cookies, music_search, proxy)
            VALUES (?, ?, 'idle', 0, 0, ?, ?, 0, 1, 1, 1, 1, ?, ?, ?, ?, ?, ?, ?)
        `);

        const existingNames = new Set(
            db.prepare('SELECT name FROM profiles').all().map((r) => r.name.toLowerCase())
        );

        const cookiesDir = path.join(resolvedPath, 'cookies');

        for (const account of accounts) {
            const profileName = (account.name || '').trim();
            const accountId = (account.id || '').trim();

            if (!profileName) {
                results.errors.push(`Row skipped: empty account name for id "${accountId}"`);
                results.skipped++;
                continue;
            }

            // Check if cookie file exists first (as requested by the user)
            const cookieFileName = `${accountId}.json`;
            const cookieFilePath = path.join(cookiesDir, cookieFileName);
            if (!accountId || !fs.existsSync(cookieFilePath)) {
                results.errors.push(`"${profileName}": skipped because no corresponding cookie file "${cookieFileName}" was found`);
                results.skipped++;
                continue;
            }

            if (existingNames.has(profileName.toLowerCase())) {
                results.errors.push(`"${profileName}": profile name already exists`);
                results.skipped++;
                continue;
            }

            const groupName = (account.group || '').trim();
            let groupId = null;
            if (groupName) {
                groupId = findOrCreateGroupByName(db, groupName);
            }

            let cookiesContent = null;
            try {
                const rawCookies = fs.readFileSync(cookieFilePath, 'utf8');
                // Validate it is valid JSON
                JSON.parse(rawCookies);
                cookiesContent = rawCookies;
            } catch (err) {
                results.errors.push(`"${profileName}": failed to parse cookie file "${cookieFileName}"`);
                results.skipped++;
                continue;
            }

            const proxy = (account.proxy || '').trim() || null;
            const id = Date.now().toString() + '_' + Math.random().toString(36).slice(2, 8);

            const videoFolder = groupName
                ? path.join(UPLOADS_DIR, groupName, profileName)
                : path.join(UPLOADS_DIR, profileName);

            try {
                if (videoFolder) {
                    fs.mkdirSync(videoFolder, { recursive: true });
                }
                insertProfile.run(id, profileName, groupId, videoFolder, accountId, null, null, null, cookiesContent, null, proxy);
                existingNames.add(profileName.toLowerCase());
                results.imported++;
            } catch (e) {
                results.errors.push(`"${profileName}": ${e.message}`);
                results.skipped++;
            }
        }

        res.json(results);
    } catch (err) {
        console.error('Folder import error:', err);
        res.status(500).json({ error: `Failed to import folder: ${err.message}` });
    }
});

app.post('/api/profiles/export-folder', async (req, res) => {
    try {
        const { profileIds, exportPath, downloadZip } = req.body;

        if (!Array.isArray(profileIds) || profileIds.length === 0) {
            return res.status(400).json({ error: 'Chưa chọn profile nào để xuất' });
        }

        // Fetch selected profiles
        const placeholders = profileIds.map(() => '?').join(',');
        const profiles = db.prepare(`SELECT * FROM profiles WHERE id IN (${placeholders})`).all(...profileIds);

        if (!profiles || profiles.length === 0) {
            return res.status(400).json({ error: 'Không tìm thấy profile nào phù hợp' });
        }

        // Fetch group names mapping
        const groupRows = db.prepare('SELECT id, name FROM groups').all();
        const groupMap = new Map(groupRows.map(g => [g.id, g.name]));

        // Determine output directory
        const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        const folderName = `TikTok_Export_selected_${profiles.length}TK_${dateStr}`;
        let targetDir;
        if (exportPath && exportPath.trim()) {
            targetDir = path.resolve(exportPath.trim());
        } else {
            targetDir = path.join(__dirname, '..', folderName);
        }

        fs.mkdirSync(targetDir, { recursive: true });

        const cookiesDir = path.join(targetDir, 'cookies');
        fs.mkdirSync(cookiesDir, { recursive: true });

        const accounts = [];
        let exportedCookiesCount = 0;
        let missingCookiesCount = 0;

        const updateAccountIdStmt = db.prepare('UPDATE profiles SET account_id = ? WHERE id = ?');

        for (const profile of profiles) {
            let accountId = (profile.account_id || '').trim();
            if (!accountId) {
                accountId = 'qr' + Math.random().toString(36).substring(2, 12);
                try {
                    updateAccountIdStmt.run(accountId, profile.id);
                } catch (e) {}
            }

            const rawCookies = (profile.cookies || '').trim();
            const cookieFilePath = path.join(cookiesDir, `${accountId}.json`);

            if (rawCookies) {
                try {
                    let cookieObj;
                    if (rawCookies.startsWith('[') || rawCookies.startsWith('{')) {
                        cookieObj = JSON.parse(rawCookies);
                    } else {
                        cookieObj = rawCookies.split(';').map(part => {
                            const [name, ...val] = part.trim().split('=');
                            return { name, value: val.join('='), domain: '.tiktok.com', path: '/' };
                        });
                    }
                    fs.writeFileSync(cookieFilePath, JSON.stringify(cookieObj, null, 2), 'utf8');
                    exportedCookiesCount++;
                } catch (err) {
                    fs.writeFileSync(cookieFilePath, '[]', 'utf8');
                    missingCookiesCount++;
                }
            } else {
                fs.writeFileSync(cookieFilePath, '[]', 'utf8');
                missingCookiesCount++;
            }

            const groupName = groupMap.get(profile.group_id) || '';

            accounts.push({
                id: accountId,
                name: profile.name,
                browser_data_dir: `C:\\Users\\PC\\Desktop\\TikTokAllInOne3.exe\\data\\browser_data\\acc_${accountId}`,
                proxy: (profile.proxy || '').trim(),
                note: "exported cookie login",
                group: groupName,
                video_folder: "",
                youtube_channels: [],
                music_claim: "",
                folder_enabled: true,
                need_login: false
            });
        }

        const instanceId = (Math.random().toString(36).substring(2, 11) + '-' + Math.random().toString(36).substring(2, 5)).toUpperCase();
        const configData = {
            instance_id: instanceId,
            accounts: accounts,
            check_interval_seconds: 300,
            max_concurrent_uploads: 2,
            download_dir: "",
            videos_per_account: 1,
            folder_threads: 2,
            delete_after_upload: false,
            music_claim: "",
            telegram_bot_token: "",
            telegram_chat_id: "",
            vps_id: "",
            hmcaptcha_apikey: "",
            backup_keep_startup: 5,
            backup_keep_daily: 7,
            groups: [],
            recently_deleted: [],
            keep_original_audio: false,
            folder_schedule: false,
            folder_schedule_gap: 0,
            folder_schedule_perday: 0,
            folder_schedule_mode: "even",
            folder_schedule_perbatch: 1,
            yt_freshness: "all",
            acc_alive: {}
        };

        fs.writeFileSync(path.join(targetDir, 'config.json'), JSON.stringify(configData, null, 2), 'utf8');
        fs.writeFileSync(path.join(targetDir, 'archive.json'), JSON.stringify({ known_ids: [] }, null, 2), 'utf8');

        let zipPath = null;
        let downloadUrl = null;

        if (downloadZip) {
            zipPath = `${targetDir}.zip`;
            try {
                execFileSync('powershell.exe', [
                    '-NoProfile',
                    '-NonInteractive',
                    '-Command',
                    `Compress-Archive -Path '${targetDir.replace(/'/g, "''")}\\*' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`
                ], { windowsHide: true });
                downloadUrl = `/api/profiles/download-export-zip?file=${encodeURIComponent(path.basename(zipPath))}`;
            } catch (zErr) {
                console.error('ZIP creation error:', zErr);
            }
        }

        return res.json({
            success: true,
            exportPath: targetDir,
            zipPath: zipPath,
            downloadUrl: downloadUrl,
            total: profiles.length,
            exportedCookies: exportedCookiesCount,
            missingCookies: missingCookiesCount
        });

    } catch (err) {
        console.error('Export folder error:', err);
        return res.status(500).json({ error: `Failed to export folder: ${err.message}` });
    }
});

app.get('/api/profiles/download-export-zip', (req, res) => {
    try {
        const fileName = req.query.file;
        if (!fileName || !fileName.endsWith('.zip')) {
            return res.status(400).send('Invalid file parameter');
        }
        const safeFileName = path.basename(fileName);
        const zipPath = path.join(__dirname, '..', safeFileName);
        if (!fs.existsSync(zipPath)) {
            return res.status(404).send('ZIP file not found');
        }
        res.download(zipPath, safeFileName);
    } catch (err) {
        res.status(500).send('Error downloading zip file');
    }
});


app.delete('/api/profiles/:id', async (req, res) => {
    const profileId = req.params.id;
    try {
        // 1. Get profile info before deleting from DB
        const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
        
        if (profile) {
            console.log(`[System] Deleting profile ${profile.name}...`);

            // 1.5. Stop any active browser sessions
            const stopSession = async (map, id) => {
                if (map.has(id)) {
                    try {
                        const session = map.get(id);
                        if (session) {
                            if (session.stop !== undefined) session.stop = true;
                            if (session.browser) await session.browser.close().catch(() => {});
                            else if (session.close) await session.close().catch(() => {});
                        }
                    } catch (e) {}
                    map.delete(id);
                }
            };
            await stopSession(manualBrowsers, profileId);
            await stopSession(engagingProfiles, profileId);
            await stopSession(loggingInProfiles, profileId);

            // Give Windows a moment to release file locks
            await new Promise(r => setTimeout(r, 1000));

            // 2. Delete browser profile folder
            const profileFolder = path.join(PROFILES_DIR, profile.name);
            if (fs.existsSync(profileFolder) && profileFolder !== PROFILES_DIR && profile.name.length > 0) {
                try {
                    fs.rmSync(profileFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
                    console.log(`[System] Deleted browser profile folder: ${profileFolder}`);
                } catch (err) {
                    console.error(`[System] Error deleting browser profile folder: ${err.message}`);
                }
            }

            // 3. Delete video upload folder (from DB field)
            const videoFolder = profile.video_folder;
            if (videoFolder && fs.existsSync(videoFolder) && videoFolder !== UPLOADS_DIR && videoFolder.length > 5) {
                try {
                    fs.rmSync(videoFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
                    console.log(`[System] Deleted video upload folder from DB: ${videoFolder}`);
                } catch (err) {
                    console.error(`[System] Error deleting video folder from DB: ${err.message}`);
                }
            }

            // 4. Also delete folder in uploads matching profile name (if it exists)
            const uploadsProfileFolder = path.join(UPLOADS_DIR, profile.name);
            if (fs.existsSync(uploadsProfileFolder) && uploadsProfileFolder !== UPLOADS_DIR && profile.name.length > 0) {
                try {
                    fs.rmSync(uploadsProfileFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
                    console.log(`[System] Deleted video upload folder matching profile name: ${uploadsProfileFolder}`);
                } catch (err) {
                    console.error(`[System] Error deleting video upload folder matching profile name: ${err.message}`);
                }
            }

            // 5. Also delete folder in uploads matching normalized/lowercase profile name (if it exists)
            const normalizedName = profile.name.toLowerCase().replace(/\s+/g, '');
            if (normalizedName) {
                const uploadsNormalizedFolder = path.join(UPLOADS_DIR, normalizedName);
                if (fs.existsSync(uploadsNormalizedFolder) && uploadsNormalizedFolder !== UPLOADS_DIR && normalizedName.length > 0) {
                    try {
                        fs.rmSync(uploadsNormalizedFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
                        console.log(`[System] Deleted video upload folder matching normalized name: ${uploadsNormalizedFolder}`);
                    } catch (err) {
                        console.error(`[System] Error deleting video upload folder matching normalized name: ${err.message}`);
                    }
                }
            }
        }

        // Delete from Database
        db.prepare('DELETE FROM profiles WHERE id = ?').run(profileId);
        res.json({ success: true });
    } catch (err) {
        console.error(`[System] Error during profile deletion: ${err.message}`);
        res.status(500).json({ error: `Failed to delete profile: ${err.message}` });
    }
});

app.post('/api/profiles/delete-multiple', async (req, res) => {
    const { profileIds } = req.body;
    if (!profileIds || !Array.isArray(profileIds) || profileIds.length === 0) {
        return res.status(400).json({ error: 'profileIds array is required' });
    }

    try {
        for (const profileId of profileIds) {
            const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
            
            if (profile) {
                console.log(`[System] Deleting profile ${profile.name}...`);

                // 1.5. Stop any active browser sessions
                const stopSession = async (map, id) => {
                    if (map.has(id)) {
                        try {
                            const session = map.get(id);
                            if (session) {
                                if (session.stop !== undefined) session.stop = true;
                                if (session.browser) await session.browser.close().catch(() => {});
                                else if (session.close) await session.close().catch(() => {});
                            }
                        } catch (e) {}
                        map.delete(id);
                    }
                };
                await stopSession(manualBrowsers, profileId);
                await stopSession(engagingProfiles, profileId);
                await stopSession(loggingInProfiles, profileId);

                // Give Windows a moment to release file locks
                await new Promise(r => setTimeout(r, 1000));

                // 2. Delete browser profile folder
                const profileFolder = path.join(PROFILES_DIR, profile.name);
                if (fs.existsSync(profileFolder) && profileFolder !== PROFILES_DIR && profile.name.length > 0) {
                    try {
                        fs.rmSync(profileFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
                        console.log(`[System] Deleted browser profile folder: ${profileFolder}`);
                    } catch (err) {
                        console.error(`[System] Error deleting browser profile folder: ${err.message}`);
                    }
                }

                // 3. Delete video upload folder (from DB field)
                const videoFolder = profile.video_folder;
                if (videoFolder && fs.existsSync(videoFolder) && videoFolder !== UPLOADS_DIR && videoFolder.length > 5) {
                    try {
                        fs.rmSync(videoFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
                        console.log(`[System] Deleted video upload folder from DB: ${videoFolder}`);
                    } catch (err) {
                        console.error(`[System] Error deleting video folder from DB: ${err.message}`);
                    }
                }

                // 4. Also delete folder in uploads matching profile name (if it exists)
                const uploadsProfileFolder = path.join(UPLOADS_DIR, profile.name);
                if (fs.existsSync(uploadsProfileFolder) && uploadsProfileFolder !== UPLOADS_DIR && profile.name.length > 0) {
                    try {
                        fs.rmSync(uploadsProfileFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
                        console.log(`[System] Deleted video upload folder matching profile name: ${uploadsProfileFolder}`);
                    } catch (err) {
                        console.error(`[System] Error deleting video upload folder matching profile name: ${err.message}`);
                    }
                }

                // 5. Also delete folder in uploads matching normalized/lowercase profile name (if it exists)
                const normalizedName = profile.name.toLowerCase().replace(/\s+/g, '');
                if (normalizedName) {
                    const uploadsNormalizedFolder = path.join(UPLOADS_DIR, normalizedName);
                    if (fs.existsSync(uploadsNormalizedFolder) && uploadsNormalizedFolder !== UPLOADS_DIR && normalizedName.length > 0) {
                        try {
                            fs.rmSync(uploadsNormalizedFolder, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
                            console.log(`[System] Deleted video upload folder matching normalized name: ${uploadsNormalizedFolder}`);
                        } catch (err) {
                            console.error(`[System] Error deleting video upload folder matching normalized name: ${err.message}`);
                        }
                    }
                }
            }

            // Delete from Database
            db.prepare('DELETE FROM profiles WHERE id = ?').run(profileId);
        }
        res.json({ success: true, count: profileIds.length });
    } catch (err) {
        console.error(`[System] Error during multiple profile deletion: ${err.message}`);
        res.status(500).json({ error: `Failed to delete profiles: ${err.message}` });
    }
});

// POST /api/profiles/clear-trash — Clear cache/trash from profile folders to free disk space
// Safely removes only Chromium cache directories, preserving auth (Cookies, Login Data, Local Storage, Preferences)
app.post('/api/profiles/clear-trash', (req, res) => {
    const { profileIds } = req.body;
    if (!profileIds || !Array.isArray(profileIds) || profileIds.length === 0) {
        return res.status(400).json({ error: 'profileIds array is required' });
    }

    // Directories safe to delete (cache only, no auth data)
    const TRASH_DIRS = [
        'Cache', 'Code Cache', 'GPUCache',
        'Service Worker',
        'GraphiteDawnCache', 'DawnWebGPUCache', 'DawnGraphiteCache',
        'ShaderCache', 'GrShaderCache',
        'Session Storage',
        'component_crx_cache', 'extensions_crx_cache',
        'segmentation_platform',
        'shared_proto_db',
        'GCM Store',
        'Site Characteristics Database',
        'Sync Data',
        'Feature Engagement Tracker',
        'Extension State', 'Extension Scripts', 'Extension Rules',
        'Search Logos',
        'VideoDecodeStats',
        'PersistentOriginTrials',
        'parcel_tracking_db',
        'Safe Browsing',
        'NativeMessagingHosts',
        // TikTok video/media cache — chiếm hàng GB mỗi profile
        'IndexedDB',
        'blob_storage',
        'BrowserMetrics',
        'Crashpad',
    ];

    // Also clear specific cache files in Default/ (not directories)
    const TRASH_FILES = [
        'TransportSecurity',   // HSTS preload cache
        'Network Persistent State',  // network state cache
        'Reporting and NEL',   // network error logging
        'OriginTrials',        // origin trial tokens (file version)
        'QuotaManager',        // quota tracking (rebuilt on next launch)
        'QuotaManager-journal',
        'LOCK',                // DB lock file
        'LOG',                 // DB log file
        'LOG.old',             // old DB log
    ];

    const results = [];
    let totalFreedBytes = 0;

    for (const profileId of profileIds) {
        const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
        if (!profile) {
            results.push({ profileId, profileName: '(unknown)', error: 'Profile not found', freedBytes: 0 });
            continue;
        }

        const profileDir = path.join(PROFILES_DIR, profile.name);
        if (!fs.existsSync(profileDir)) {
            results.push({ profileId, profileName: profile.name, error: 'Profile folder not found', freedBytes: 0 });
            continue;
        }

        let profileFreedBytes = 0;

        // Helper: recursive directory size (before deletion)
        const getDirSize = (dirPath) => {
            let size = 0;
            try {
                const entries = fs.readdirSync(dirPath, { withFileTypes: true });
                for (const entry of entries) {
                    const fullPath = path.join(dirPath, entry.name);
                    try {
                        if (entry.isDirectory()) {
                            size += getDirSize(fullPath);
                        } else if (entry.isFile()) {
                            size += fs.statSync(fullPath).size;
                        }
                    } catch (e) { /* skip inaccessible entry */ }
                }
            } catch (e) { /* directory not accessible */ }
            return size;
        };

        // Helper: sync sleep (ms), works on all platforms
        const syncSleep = (ms) => {
            const end = Date.now() + ms;
            while (Date.now() < end) { /* spin */ }
        };

        // Helper: remove a path with retry (Windows may lock files briefly)
        const rmWithRetry = (targetPath) => {
            let bytes = 0;
            try {
                bytes = getDirSize(targetPath);
            } catch (e) { /* size check failed, still try to delete */ }

            for (let attempt = 0; attempt < 3; attempt++) {
                try {
                    if (fs.existsSync(targetPath)) {
                        fs.rmSync(targetPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
                    }
                    break; // success
                } catch (e) {
                    if (attempt < 2) {
                        syncSleep(200 * (attempt + 1));
                    } else {
                        console.error(`[ClearTrash] Failed to delete ${targetPath}: ${e.message}`);
                    }
                }
            }
            return bytes;
        };

        // Delete trash directories in profile root and Default/
        for (const trashDir of TRASH_DIRS) {
            // Check in profile root
            const rootPath = path.join(profileDir, trashDir);
            if (fs.existsSync(rootPath)) {
                profileFreedBytes += rmWithRetry(rootPath);
            }
            // Check in Default/ subfolder
            const defaultPath = path.join(profileDir, 'Default', trashDir);
            if (fs.existsSync(defaultPath)) {
                profileFreedBytes += rmWithRetry(defaultPath);
            }
        }

        // Delete specific trash files in Default/
        for (const trashFile of TRASH_FILES) {
            const filePath = path.join(profileDir, 'Default', trashFile);
            if (fs.existsSync(filePath)) {
                try {
                    const fileSize = fs.statSync(filePath).size;
                    fs.rmSync(filePath, { force: true, maxRetries: 3, retryDelay: 100 });
                    profileFreedBytes += fileSize;
                } catch (e) {
                    console.error(`[ClearTrash] Failed to delete ${filePath}: ${e.message}`);
                }
            }
        }

        totalFreedBytes += profileFreedBytes;
        const freedMB = (profileFreedBytes / (1024 * 1024)).toFixed(1);
        console.log(`[ClearTrash] ${profile.name}: freed ${freedMB} MB`);
        results.push({
            profileId,
            profileName: profile.name,
            freedBytes: profileFreedBytes,
            freedMB: parseFloat(freedMB),
        });
    }

    const totalMB = (totalFreedBytes / (1024 * 1024)).toFixed(1);
    console.log(`[ClearTrash] Total freed: ${totalMB} MB across ${profileIds.length} profile(s)`);
    res.json({
        success: true,
        totalFreedBytes,
        totalFreedMB: parseFloat(totalMB),
        results,
    });
});

// POST /api/system/clear-debug — Xóa debug PNG + truncate automation.log để giải phóng dung lượng
app.post('/api/system/clear-debug', (req, res) => {
    try {
        let freedBytes = 0;

        // Xóa tất cả file debug_*.png trong thư mục backend
        const backendDir = __dirname;
        const entries = fs.readdirSync(backendDir);
        let deletedFiles = 0;
        for (const entry of entries) {
            if (entry.startsWith('debug_') && entry.endsWith('.png')) {
                const filePath = path.join(backendDir, entry);
                try {
                    freedBytes += fs.statSync(filePath).size;
                    fs.rmSync(filePath, { force: true });
                    deletedFiles++;
                } catch (e) {
                    console.error(`[ClearDebug] Failed to delete ${filePath}: ${e.message}`);
                }
            }
        }

        // Truncate automation.log (xóa nội dung nhưng giữ file)
        const logPath = path.join(backendDir, 'automation.log');
        let logFreedBytes = 0;
        if (fs.existsSync(logPath)) {
            try {
                logFreedBytes = fs.statSync(logPath).size;
                fs.writeFileSync(logPath, `[${new Date().toISOString()}] Log cleared by user\n`);
                freedBytes += logFreedBytes;
                console.log(`[ClearDebug] Truncated automation.log (freed ${(logFreedBytes / 1024 / 1024).toFixed(1)} MB)`);
            } catch (e) {
                console.error(`[ClearDebug] Failed to truncate automation.log: ${e.message}`);
            }
        }

        const freedMB = (freedBytes / 1024 / 1024).toFixed(1);
        console.log(`[ClearDebug] Deleted ${deletedFiles} debug PNG files, freed ${freedMB} MB total`);
        res.json({
            success: true,
            deletedFiles,
            freedMB: parseFloat(freedMB),
            message: `Đã xóa ${deletedFiles} file debug và dọn log, giải phóng ${freedMB} MB`,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// GET /api/kernels — custom Chromium kernels found under <repo>/kernels
app.get('/api/kernels', (req, res) => {
    res.json(listKernels().map((k) => ({
        name: k.name,
        version: readKernelVersion(k.executable)
    })));
});

app.patch('/api/profiles/:id', (req, res) => {
    const { name, video_folder, proxy, use_proxy, is_scheduled, auto_increment_schedule, schedule_interval, set_music, upload_count, channel_ids, needs_render, remove_title, need_content_check, render_video_long, cookies, music_search, render_concat_video } = req.body;
    const profileId = req.params.id;

    // Check if profile exists
    const currentProfile = db.prepare('SELECT name FROM profiles WHERE id = ?').get(profileId);
    if (!currentProfile) return res.status(404).json({ error: 'Profile not found' });

    if ('group_id' in req.body) {
        const normalizedGroupId = normalizeGroupId(req.body.group_id);
        if (normalizedGroupId !== undefined) {
            if (normalizedGroupId !== null) {
                try {
                    assertGroupExists(db, normalizedGroupId);
                } catch (err) {
                    return res
                        .status(err.status || 400)
                        .json({ error: err.message });
                }
            }
            db.prepare('UPDATE profiles SET group_id = ? WHERE id = ?').run(
                normalizedGroupId,
                profileId
            );
        }
    }

    if (name !== undefined) {
        if (currentProfile.name !== name) {
            // Check if new name exists
            const existing = db.prepare('SELECT id FROM profiles WHERE name = ?').get(name);
            if (existing) return res.status(400).json({ error: 'Profile name already exists' });

            // Rename folder
            const oldPath = path.join(PROFILES_DIR, currentProfile.name);
            const newPath = path.join(PROFILES_DIR, name);
            try {
                if (fs.existsSync(oldPath)) {
                    fs.renameSync(oldPath, newPath);
                    console.log(`Renamed profile folder from ${currentProfile.name} to ${name}`);
                }
                const result = db.prepare('UPDATE profiles SET name = ? WHERE id = ?').run(name, profileId);
                console.log(`Database update for name: ${result.changes} rows affected`);
            } catch (err) {
                console.error('Rename folder error:', err);
                return res.status(500).json({ error: 'Failed to rename profile directory' });
            }
        }
    }
    if (video_folder !== undefined) {
        db.prepare('UPDATE profiles SET video_folder = ? WHERE id = ?').run(video_folder, profileId);
    }
    if (proxy !== undefined) {
        db.prepare('UPDATE profiles SET proxy = ? WHERE id = ?').run(proxy, profileId);
    }
    if (use_proxy !== undefined || req.body.use_proxy !== undefined) {
        const targetVal = use_proxy !== undefined ? use_proxy : req.body.use_proxy;
        const val = targetVal ? 1 : 0;
        db.prepare('UPDATE profiles SET use_proxy = ? WHERE id = ?').run(val, profileId);
    }
    if (is_scheduled !== undefined) {
        const val = is_scheduled ? 1 : 0;
        db.prepare('UPDATE profiles SET is_scheduled = ? WHERE id = ?').run(val, profileId);
    }
    if (set_music !== undefined) {
        const val = set_music ? 1 : 0;
        db.prepare('UPDATE profiles SET set_music = ? WHERE id = ?').run(val, profileId);
    }
    if (auto_increment_schedule !== undefined) {
        const val = auto_increment_schedule ? 1 : 0;
        db.prepare('UPDATE profiles SET auto_increment_schedule = ? WHERE id = ?').run(val, profileId);
    }
    if (schedule_interval !== undefined) {
        const intervalNum = Number(schedule_interval);
        const val = [5, 10, 15, 20].includes(intervalNum) ? intervalNum : 5;
        db.prepare('UPDATE profiles SET schedule_interval = ? WHERE id = ?').run(val, profileId);
    }
    if (upload_count !== undefined) {
        db.prepare('UPDATE profiles SET upload_count = ? WHERE id = ?').run(upload_count, profileId);
    }
    if (channel_ids !== undefined) {
        db.prepare('UPDATE profiles SET channel_ids = ? WHERE id = ?').run(channel_ids, profileId);
    }
    if (needs_render !== undefined) {
        const val = needs_render ? 1 : 0;
        db.prepare('UPDATE profiles SET needs_render = ? WHERE id = ?').run(val, profileId);
    }
    if (remove_title !== undefined) {
        const val = remove_title ? 1 : 0;
        db.prepare('UPDATE profiles SET remove_title = ? WHERE id = ?').run(val, profileId);
    }
    if (need_content_check !== undefined) {
        const val = need_content_check ? 1 : 0;
        db.prepare('UPDATE profiles SET need_content_check = ? WHERE id = ?').run(val, profileId);
    }
    if (render_video_long !== undefined) {
        const val = render_video_long ? 1 : 0;
        db.prepare('UPDATE profiles SET render_video_long = ? WHERE id = ?').run(val, profileId);
    }
    if (render_concat_video !== undefined) {
        const val = render_concat_video ? 1 : 0;
        db.prepare('UPDATE profiles SET render_concat_video = ? WHERE id = ?').run(val, profileId);
    }
    if (cookies !== undefined) {
        db.prepare('UPDATE profiles SET cookies = ? WHERE id = ?').run(cookies, profileId);
    }
    if (music_search !== undefined) {
        db.prepare('UPDATE profiles SET music_search = ? WHERE id = ?').run(music_search, profileId);
    }
    if (req.body.use_fingerprint !== undefined) {
        const val = req.body.use_fingerprint ? 1 : 0;
        db.prepare('UPDATE profiles SET use_fingerprint = ? WHERE id = ?').run(val, profileId);
    }
    if (req.body.use_patchright !== undefined) {
        const val = req.body.use_patchright ? 1 : 0;
        db.prepare('UPDATE profiles SET use_patchright = ? WHERE id = ?').run(val, profileId);
    }
    if (req.body.kernel_path !== undefined) {
        const val = String(req.body.kernel_path || '').trim() || null;
        db.prepare('UPDATE profiles SET kernel_path = ? WHERE id = ?').run(val, profileId);
    }

    res.json({ success: true });
});

// POST /api/profiles/bulk-update — Update multiple profiles simultaneously
app.post('/api/profiles/bulk-update', (req, res) => {
    const { profileIds, updates } = req.body;
    if (!Array.isArray(profileIds) || profileIds.length === 0 || !updates || typeof updates !== 'object') {
        return res.status(400).json({ error: 'profileIds array and updates object required' });
    }

    const allowedFields = [
        'group_id', 'proxy', 'use_proxy', 'is_scheduled', 'auto_increment_schedule',
        'schedule_interval', 'set_music', 'upload_count', 'channel_ids', 'needs_render',
        'remove_title', 'need_content_check', 'render_video_long', 'render_concat_video',
        'cookies', 'music_search', 'use_fingerprint', 'use_patchright', 'kernel_path'
    ];

    const booleanFields = [
        'use_proxy', 'is_scheduled', 'set_music', 'auto_increment_schedule',
        'needs_render', 'remove_title', 'need_content_check', 'render_video_long',
        'render_concat_video', 'use_fingerprint', 'use_patchright'
    ];

    const fieldsToUpdate = [];
    const values = [];

    for (const field of allowedFields) {
        if (field in updates && updates[field] !== undefined) {
            let val = updates[field];
            if (booleanFields.includes(field)) {
                val = val ? 1 : 0;
            }
            fieldsToUpdate.push(`${field} = ?`);
            values.push(val);
        }
    }

    if (fieldsToUpdate.length === 0) {
        return res.status(400).json({ error: 'No valid update fields provided' });
    }

    const setClause = fieldsToUpdate.join(', ');
    const stmt = db.prepare(`UPDATE profiles SET ${setClause} WHERE id = ?`);

    const updateMany = db.transaction((ids) => {
        let count = 0;
        for (const id of ids) {
            const result = stmt.run(...values, id);
            count += result.changes;
        }
        return count;
    });

    try {
        const totalUpdated = updateMany(profileIds);
        res.json({ success: true, count: totalUpdated });
    } catch (err) {
        console.error('Bulk update error:', err);
        res.status(500).json({ error: `Bulk update failed: ${err.message}` });
    }
});

// Fingerprint management endpoints
app.post('/api/profiles/:id/random-fingerprint', (req, res) => {
    const profileId = req.params.id;
    const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
    if (!profile) return res.status(404).json({ error: 'Profile not found' });

    const generated = fingerprintGenerator.getFingerprint();
    db.prepare('UPDATE profiles SET fingerprint = ?, use_fingerprint = 1 WHERE id = ?').run(JSON.stringify(generated), profileId);
    console.log(`[${profile.name}] Reset/randomized fingerprint`);
    res.json({ success: true, fingerprint: generated });
});

app.post('/api/profiles/:id/toggle-fingerprint', (req, res) => {
    const profileId = req.params.id;
    const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
    if (!profile) return res.status(404).json({ error: 'Profile not found' });

    const newUseVal = profile.use_fingerprint === 0 ? 1 : 0;
    db.prepare('UPDATE profiles SET use_fingerprint = ? WHERE id = ?').run(newUseVal, profileId);
    res.json({ success: true, use_fingerprint: newUseVal });
});

app.get('/api/groups', (req, res) => {
    try {
        res.json(listGroups(db));
    } catch (err) {
        res.status(err.status || 400).json({ error: err.message });
    }
});

app.post('/api/groups', (req, res) => {
    try {
        const rawId = req.body.id;
        const id =
            typeof rawId === 'string' && rawId.trim() !== ''
                ? rawId.trim()
                : randomUUID();
        createGroup(db, { id, name: req.body.name });
        res.json({ success: true, id });
    } catch (err) {
        res.status(err.status || 400).json({ error: err.message });
    }
});

app.patch('/api/groups/:id', (req, res) => {
    try {
        renameGroup(db, { id: req.params.id, name: req.body.name });
        res.json({ success: true });
    } catch (err) {
        res.status(err.status || 400).json({ error: err.message });
    }
});

app.delete('/api/groups/:id', (req, res) => {
    try {
        deleteGroup(db, req.params.id);
        res.json({ success: true });
    } catch (err) {
        res.status(err.status || 400).json({ error: err.message });
    }
});

app.get('/api/profiles/:id/schedules', (req, res) => {
    try {
        const schedules = db.prepare('SELECT time FROM profile_schedules WHERE profile_id = ? ORDER BY time ASC').all(req.params.id);
        res.json(schedules.map(s => s.time));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/profiles/:id/schedules', (req, res) => {
    const { times } = req.body; // Array of "HH:mm"
    if (!Array.isArray(times)) return res.status(400).json({ error: 'times must be an array' });

    try {
        db.transaction(() => {
            db.prepare('DELETE FROM profile_schedules WHERE profile_id = ?').run(req.params.id);
            const insert = db.prepare('INSERT INTO profile_schedules (profile_id, time) VALUES (?, ?)');
            for (const time of times) {
                if (/^\d{2}:\d{2}$/.test(time)) {
                    insert.run(req.params.id, time);
                }
            }
        })();
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/config', (req, res) => {
    const rows = db.prepare('SELECT * FROM config').all();
    const config = {};
    rows.forEach(r => {
        // Convert to number if possible
        const val = r.value;
        config[r.key] = isNaN(val) ? val : Number(val);
    });
    res.json(config);
});

app.post('/api/select-folder', (req, res) => {
    let script = '';

    if (process.platform === 'darwin') {
        script = `osascript -e 'tell application (path to frontmost application as text) to POSIX path of (choose folder with prompt "Select Video Folder")'`;
    } else if (process.platform === 'win32') {
        script = `powershell -Command "$app = New-Object -ComObject Shell.Application; $folder = $app.BrowseForFolder(0, 'Select Folder', 64); if ($folder) { $folder.Self.Path }"`;
    } else {
        return res.status(501).json({ error: 'Folder picker not supported on this platform' });
    }

    exec(script, (error, stdout, stderr) => {
        if (error) {
            console.error(`Folder picker error: ${error.message}`);
            return res.status(500).json({ error: 'Folder selection cancelled or failed' });
        }
        const selectedPath = stdout.trim();
        if (!selectedPath) return res.status(500).json({ error: 'No folder selected' });
        res.json({ path: selectedPath });
    });
});

app.post('/api/select-image-file', (req, res) => {
    let script = '';

    if (process.platform === 'darwin') {
        script = `osascript -e 'POSIX path of (choose file of type {"public.png","public.jpeg","com.compuserve.gif"} with prompt "Select Avatar Image")'`;
    } else if (process.platform === 'win32') {
        script = `powershell -Command "Add-Type -AssemblyName System.Windows.Forms; \\$dialog = New-Object System.Windows.Forms.OpenFileDialog; \\$dialog.Filter = 'Image Files (*.png;*.jpg;*.jpeg)|*.png;*.jpg;*.jpeg'; \\$dialog.Title = 'Select Avatar Image'; if (\\$dialog.ShowDialog() -eq 'OK') { \\$dialog.FileName }"`;
    } else {
        return res.status(501).json({ error: 'File picker not supported on this platform' });
    }

    exec(script, (error, stdout, stderr) => {
        if (error) {
            console.error(`Image file picker error: ${error.message}`);
            return res.status(500).json({ error: 'File selection cancelled or failed' });
        }
        const selectedPath = stdout.trim();
        if (!selectedPath) return res.status(500).json({ error: 'No file selected' });
        res.json({ path: selectedPath });
    });
});

app.post('/api/config', (req, res) => {
    Object.entries(req.body).forEach(([k, v]) => setConfig(k, v));
    res.json({ success: true });
});

function sanitizeToAscii(str) {
    if (!str) return '';
    // Normalize to decompose combined graphemes (removes Vietnamese accents)
    let sanitized = str.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    // Replace custom letters like đ, Đ
    sanitized = sanitized.replace(/đ/g, 'd').replace(/Đ/g, 'D');
    // Keep only letters, digits, spaces, hyphens, and underscores
    sanitized = sanitized.replace(/[^a-zA-Z0-9\s\-_]/g, '');
    // Clean spaces
    sanitized = sanitized.trim().replace(/\s+/g, ' ');
    return sanitized;
}

// ============================================================================
// Clipboard Video Queue — mobile app copies a link, POSTs it here, backend
// queues it in SQLite and downloads it in the background (yt-dlp / direct HTTP).
// Downloaded files land in CLIPBOARD_INBOX_DIR untouched — no render/upload.
// ============================================================================
function requireClipboardApiKey(req, res, next) {
    const key = req.get('x-api-key');
    if (!key || key !== getConfig('clipboardApiKey', null)) {
        // Always 200: a non-2xx response makes iOS Shortcuts treat the automation run as
        // failed, which after repeated failures gets the automation silently disabled.
        // success:false + message is how callers detect the real outcome instead.
        return res.status(200).json({ success: false, error: 'Invalid or missing x-api-key' });
    }
    next();
}

let clipboardActiveDownloads = 0;

const KUAISHOU_MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const DOUYIN_WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
// Douyin hands back one url_list per rendition pointing at different CDN edges, and
// some of those edges are unroutable from outside China. Walk a handful before failing.
const DOUYIN_CDN_ATTEMPTS = 6;

// axios `timeout` only covers the wait for response headers. Once the body is
// streaming, a CDN that stops sending mid-file leaves the pipe hanging forever
// (no 'finish', no 'error'), which pins a queue slot until the process restarts.
const CLIPBOARD_STREAM_IDLE_MS = 60000;

function streamResponseToFile(httpResponse, destPath, idleMs = CLIPBOARD_STREAM_IDLE_MS) {
    return new Promise((resolve, reject) => {
        const source = httpResponse.data;
        const writer = fs.createWriteStream(destPath);
        let settled = false;
        let idleTimer = null;
        const finish = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(idleTimer);
            if (err) {
                try { source.destroy(); } catch (e) {}
                writer.destroy();
                reject(err);
            } else {
                resolve();
            }
        };
        const armIdle = () => {
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => finish(new Error(`Download stalled: no data for ${idleMs / 1000}s`)), idleMs);
        };
        source.on('data', armIdle);
        source.on('error', finish);
        writer.on('error', finish);
        writer.on('finish', () => finish());
        armIdle();
        source.pipe(writer);
    });
}

function isDirectVideoUrl(url) {
    return /\.(mp4|mov|webm|mkv)(\?.*)?$/i.test(url);
}

function isKuaishouUrl(url) {
    try {
        return /(^|\.)kuaishou\.com$|(^|\.)chenzhongtech\.com$/.test(new URL(url).hostname);
    } catch (e) {
        return false;
    }
}

// yt-dlp has no Kuaishou extractor (upstream tracking issue: yt-dlp/yt-dlp#14010).
// Kuaishou's mobile SSR page embeds the direct CDN mp4 URL(s) as plain JSON
// ("mainMvUrls") inside the page HTML, so we resolve it ourselves: follow the
// share-link redirect with a mobile UA, then regex the JSON out of the markup.
async function resolveKuaishouVideoUrl(shareUrl) {
    const res = await axios.get(shareUrl, {
        headers: { 'User-Agent': KUAISHOU_MOBILE_UA },
        maxRedirects: 5,
        timeout: 20000,
        responseType: 'text',
        proxy: false
    });
    const match = String(res.data).match(/"mainMvUrls"\s*:\s*(\[\{.*?\}\])/);
    if (!match) throw new Error('Kuaishou: video URL not found in page (removed/private, or page layout changed)');
    let urls;
    try {
        urls = JSON.parse(match[1]);
    } catch (e) {
        throw new Error('Kuaishou: failed to parse video URL data');
    }
    if (!Array.isArray(urls) || urls.length === 0 || !urls[0].url) throw new Error('Kuaishou: no video URL found');
    return { url: urls[0].url, caption: extractKuaishouCaption(res.data) };
}

async function resolveAndNormalizeUrl(urlStr) {
    if (!urlStr || typeof urlStr !== 'string') return urlStr;
    let target = urlStr.trim();
    if (/v\.douyin\.com/i.test(target)) {
        try {
            const res = await axios.get(target, {
                maxRedirects: 0,
                validateStatus: null,
                timeout: 10000,
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
            });
            if (res.headers && res.headers.location) {
                target = res.headers.location;
            }
        } catch (e) {
            console.log(`[resolveAndNormalizeUrl] Failed redirect resolution for ${target}:`, e.message);
        }
    }
    return target.replace(/https?:\/\/(?:www\.)?iesdouyin\.com\/share\/(video|note)\/(\d+)/i, 'https://www.douyin.com/$1/$2');
}

// Turn a video title/caption into a Windows-safe file base name. Keeps Unicode
// (Chinese/Vietnamese titles are the norm here), drops hashtags when there is
// other text left, and caps the length so the full path stays well under MAX_PATH.
function titleToFileBase(title, maxLen = 80) {
    if (!title || typeof title !== 'string') return '';
    let s = title.replace(/[\r\n\t]+/g, ' ');
    const withoutTags = s.replace(/#[^\s#]+/g, ' ').replace(/@[^\s@]+/g, ' ');
    if (withoutTags.trim()) s = withoutTags;
    s = s.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
    s = Array.from(s).slice(0, maxLen).join('').trim();
    s = s.replace(/[. ]+$/, '');
    if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = `_${s}`;
    return s;
}

// Rename a finished download to "<title>.mp4" inside the same folder, adding
// " (2)", " (3)"… on collision. Any failure keeps the original file name.
function renameToTitle(filePath, title) {
    const base = titleToFileBase(title);
    if (!base) return filePath;
    const dir = path.dirname(filePath);
    const ext = path.extname(filePath) || '.mp4';
    let target = path.join(dir, `${base}${ext}`);
    for (let n = 2; fs.existsSync(target); n++) target = path.join(dir, `${base} (${n})${ext}`);
    try {
        fs.renameSync(filePath, target);
        return target;
    } catch (e) {
        console.log(`[ClipboardQueue] Could not rename to title "${base}": ${e.message}`);
        return filePath;
    }
}

function extractKuaishouCaption(html) {
    const m = String(html).match(/"caption"\s*:\s*("(?:[^"\\]|\\.)*")/);
    if (!m) return '';
    try { return JSON.parse(m[1]); } catch (e) { return ''; }
}

async function downloadClipboardVideo(rawUrl) {
    const url = await resolveAndNormalizeUrl(rawUrl);
    let videoTitle = '';
    const safeSpawn = (cmd, args, timeoutMs = 300000) => {
        const child = spawn(cmd, args);
        let timeout = null;
        if (timeoutMs > 0) {
            timeout = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} }, timeoutMs);
        }
        const cleanup = () => { clearTimeout(timeout); };
        child.on('close', cleanup);
        child.on('error', cleanup);
        return child;
    };

    const safeFileName = `clipboard_${Date.now()}_${randomUUID().slice(0, 8)}.mp4`;
    const destPath = path.join(CLIPBOARD_INBOX_DIR, safeFileName);

    if (isKuaishouUrl(url)) {
        const { url: directUrl, caption } = await resolveKuaishouVideoUrl(url);
        videoTitle = caption;
        const httpResponse = await axios({ method: 'GET', url: directUrl, responseType: 'stream', timeout: 60000, headers: { 'User-Agent': KUAISHOU_MOBILE_UA }, proxy: false });
        try {
            await streamResponseToFile(httpResponse, destPath);
        } catch (err) {
            try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (e) {}
            throw err;
        }
    } else if (isDouyinVideoUrl(url)) {
        // yt-dlp can no longer fetch Douyin: its extractor calls the web detail API
        // unsigned, and Douyin now answers that with 403 "Blocked by
        // ArgusSecurityPlugin Uifid Not Found" regardless of cookies or source IP.
        // resolveDouyinVideoUrls drives a real browser session instead and reads the
        // CDN URLs straight off the detail response.
        const videoId = extractDouyinVideoId(url);
        if (!videoId) throw new Error('Douyin: could not read a video id out of the URL');
        const { urls, desc } = await resolveDouyinVideoUrls(videoId);
        videoTitle = desc;
        let lastErr = null;
        let saved = false;
        for (const candidate of urls.slice(0, DOUYIN_CDN_ATTEMPTS)) {
            try {
                const httpResponse = await axios({
                    method: 'GET',
                    url: candidate,
                    responseType: 'stream',
                    timeout: 60000,
                    maxRedirects: 5,
                    headers: { 'User-Agent': DOUYIN_WEB_UA, Referer: 'https://www.douyin.com/' },
                    proxy: false
                });
                await streamResponseToFile(httpResponse, destPath);
                saved = true;
                break;
            } catch (err) {
                lastErr = err;
                // A half-written file would otherwise pass the "output file is missing" check.
                try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (e) {}
                let host = candidate;
                try { host = new URL(candidate).hostname; } catch (e) {}
                console.log(`[ClipboardQueue] Douyin CDN ${host} failed: ${String(err.message || err).slice(0, 140)}`);
            }
        }
        if (!saved) throw new Error(`Douyin: all ${Math.min(urls.length, DOUYIN_CDN_ATTEMPTS)} CDN URLs failed. Last error: ${lastErr && (lastErr.message || lastErr)}`);
    } else if (isDirectVideoUrl(url)) {
        try { videoTitle = decodeURIComponent(path.basename(new URL(url).pathname)).replace(/\.[^.]+$/, ''); } catch (e) {}
        const httpResponse = await axios({ method: 'GET', url, responseType: 'stream', timeout: 60000 });
        try {
            await streamResponseToFile(httpResponse, destPath);
        } catch (err) {
            try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (e) {}
            throw err;
        }
    } else {
        // Douyin (and some other sites) reject requests without a "fresh" cookie jar
        // (an anti-bot fingerprint cookie set by visiting the site in a real browser),
        // even for public videos. Reuse the same cookies.txt as the YouTube branches —
        // yt-dlp only sends cookies matching each request's domain, so this is safe.
        const cookiesPath = path.join(__dirname, 'cookies.txt');
        const cookieArgs = fs.existsSync(cookiesPath) ? ['--cookies', cookiesPath] : [];
        // Douyin's anti-bot randomly 403s / returns an empty body even with valid cookies
        // and impersonation (~50% of requests, confirmed empirically) — retry a few times
        // before giving up, since a retry almost always gets through.
        // Attempt 1 is direct; later attempts go through a random profile proxy because
        // Douyin also blocks the machine's own IP after a burst of downloads.
        const proxyPool = getYtDlpProxyPool();
        // 1 direct attempt + up to 4 proxy attempts, never the same proxy twice per job
        const maxAttempts = 1 + Math.min(4, proxyPool.length) + (proxyPool.length ? 0 : 2);
        const triedProxies = new Set();
        let lastErr;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const proxyUrl = attempt > 1 ? pickRandom(proxyPool.filter(u => !triedProxies.has(u))) : null;
            if (proxyUrl) triedProxies.add(proxyUrl);
            const proxyArgs = proxyUrl ? ['--proxy', proxyUrl] : [];
            try {
                await new Promise((resolve, reject) => {
                    const child = safeSpawn('yt-dlp', [
                        '--js-runtimes', `node:${process.execPath}`,
                        '--impersonate', 'chrome',
                        ...cookieArgs,
                        ...proxyArgs,
                        url,
                        '-o', destPath,
                        '-f', 'bestvideo[height<=1080]+bestaudio/best/best',
                        '--merge-output-format', 'mp4',
                        '--no-playlist',
                        // Print the title to stdout (used for the file name) while still
                        // downloading; --print alone would imply --simulate.
                        '--no-simulate',
                        '--encoding', 'utf-8',
                        '--print', 'title',
                    ]);

                    const timeout = setTimeout(() => {
                        try { child.kill(); } catch (e) {}
                        reject(new Error('yt-dlp timed out after 5 minutes'));
                    }, 300000); // 5 minutes timeout

                    let stderrData = '';
                    let stdoutData = '';
                    child.stdout.setEncoding('utf8'); // don't split multi-byte chars across chunks
                    child.stdout.on('data', (data) => {
                        stdoutData += data;
                        const firstLine = stdoutData.split(/\r?\n/).find(l => l.trim());
                        if (firstLine) videoTitle = firstLine.trim();
                    });
                    child.stderr.on('data', (data) => { stderrData += data.toString(); });
                    child.on('close', (code) => {
                        clearTimeout(timeout);
                        if (code === 0) resolve();
                        else reject(new Error(`yt-dlp exited with code ${code}. Stderr: ${stderrData}`));
                    });
                    child.on('error', (err) => { 
                        clearTimeout(timeout);
                        try { child.kill(); } catch (e) {} 
                        reject(err); 
                    });
                });
                lastErr = null;
                break;
            } catch (err) {
                lastErr = err;
                if (proxyUrl && isProxyTransportError(err.message)) benchYtDlpProxy(proxyUrl);
                // "Fresh cookies ... are needed" is an anti-bot/signature wall, not an IP
                // block: every proxy gets the same answer, so retrying only burns the pool
                // (and benches good proxies on the way). Give up after the first attempt.
                if (/Fresh cookies/i.test(String(err.message || err))) break;
                if (attempt < maxAttempts) {
                    const via = proxyUrl ? ` via proxy ${proxyUrl.replace(/\/\/.*@/, '//***@')}` : ' (direct)';
                    console.log(`[ClipboardQueue] yt-dlp attempt ${attempt}${via} failed, retrying: ${String(err.message).split('\n')[0].slice(0, 200)}`);
                    await new Promise((r) => setTimeout(r, 2000));
                }
            }
        }
        if (lastErr) throw lastErr;
    }

    if (!fs.existsSync(destPath)) throw new Error('Download finished but output file is missing');
    return renameToTitle(destPath, videoTitle);
}

function processClipboardQueue() {
    const concurrency = Number(getConfig('clipboardQueueConcurrency', 2));
    while (clipboardActiveDownloads < concurrency) {
        const job = db.prepare("SELECT * FROM video_queue WHERE status = 'pending' ORDER BY created_at ASC LIMIT 1").get();
        if (!job) break;
        db.prepare("UPDATE video_queue SET status = 'downloading', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(job.id);
        clipboardActiveDownloads++;
        downloadClipboardVideo(job.source_url)
            .then((filePath) => {
                db.prepare("UPDATE video_queue SET status = 'done', file_path = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(filePath, job.id);
                console.log(`[ClipboardQueue] Job ${job.id} done -> ${filePath}`);
            })
            .catch((err) => {
                db.prepare("UPDATE video_queue SET status = 'failed', error = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(String(err.message || err), job.id);
                console.error(`[ClipboardQueue] Job ${job.id} failed:`, err.message || err);
            })
            .finally(() => {
                clipboardActiveDownloads--;
                processClipboardQueue();
            });
    }
}

// Recover jobs stuck mid-download from a previous crash/restart, then start draining the queue
db.prepare("UPDATE video_queue SET status = 'pending', updated_at = CURRENT_TIMESTAMP WHERE status = 'downloading'").run();
processClipboardQueue();

// POST /api/clipboard/enqueue — mobile app calls this right after clipboard copy detected
app.post('/api/clipboard/enqueue', requireClipboardApiKey, async (req, res) => {
    const { url, device_id } = req.body || {};
    if (!url || typeof url !== 'string') {
        return res.status(200).json({ success: false, error: 'url is required' });
    }

    // Share/clipboard text from apps like Kuaishou/TikTok often glues a caption onto the
    // link ("<caption> https://..." or the reverse), and some Shortcuts automations
    // percent-encode the whole blob before sending it. Decode first so any hidden
    // whitespace/punctuation resurfaces, then pull out just the http(s) link.
    let decoded = url.trim();
    try { decoded = decodeURIComponent(decoded); } catch (e) { /* not (fully) percent-encoded, use as-is */ }
    const linkMatch = decoded.match(/https?:\/\/[^\s"'<>]+/);
    let candidate = linkMatch ? linkMatch[0] : url.trim();
    candidate = await resolveAndNormalizeUrl(candidate);

    let parsed;
    try {
        parsed = new URL(candidate);
        if (!/^https?:$/.test(parsed.protocol)) throw new Error('not http(s)');
    } catch (e) {
        return res.status(200).json({ success: false, error: 'url must be a valid http(s) URL' });
    }

    // Douyin /note/<id> posts are photo galleries with no video track, so there is
    // nothing for the queue to download — reject them here instead of letting every
    // one of them burn a download slot and land in the queue as a failure.
    if (isDouyinNoteUrl(parsed.href)) {
        return res.status(200).json({ success: false, error: 'Douyin /note/ links are photo posts, not videos' });
    }

    const dup = db.prepare("SELECT id, status FROM video_queue WHERE source_url = ? AND status IN ('pending','downloading')").get(parsed.href);
    if (dup) {
        return res.status(200).json({ success: true, id: dup.id, status: dup.status, message: 'Already queued' });
    }

    const id = randomUUID();
    db.prepare('INSERT INTO video_queue (id, source_url, device_id, status) VALUES (?, ?, ?, ?)')
        .run(id, parsed.href, device_id || null, 'pending');

    res.status(200).json({ success: true, id, status: 'pending' });
    processClipboardQueue();
});

// GET /api/clipboard/queue — list queued/downloading/done/failed jobs (dashboard use, no api key needed like other local dashboard routes)
app.get('/api/clipboard/queue', (req, res) => {
    const { status, limit } = req.query;
    let sql = 'SELECT * FROM video_queue';
    const params = [];
    if (status) {
        sql += ' WHERE status = ?';
        params.push(status);
        sql += ' ORDER BY created_at DESC LIMIT ?';
    } else {
        // Ưu tiên hiển thị: downloading -> failed -> pending -> done
        sql += ` ORDER BY 
            CASE status 
                WHEN 'downloading' THEN 1 
                WHEN 'failed' THEN 2 
                WHEN 'pending' THEN 3 
                ELSE 4 
            END ASC, created_at DESC LIMIT ?`;
    }
    params.push(Number(limit) || 100);
    res.json(db.prepare(sql).all(...params));
});

// GET /api/clipboard/queue/:id — single job status (mobile app can poll this)
app.get('/api/clipboard/queue/:id', (req, res) => {
    const job = db.prepare('SELECT * FROM video_queue WHERE id = ?').get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    res.json(job);
});

// POST /api/clipboard/queue/:id/retry — re-queue a failed job
app.post('/api/clipboard/queue/:id/retry', (req, res) => {
    const job = db.prepare('SELECT * FROM video_queue WHERE id = ?').get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (job.status !== 'failed') return res.status(400).json({ error: `Only failed jobs can be retried (current status: ${job.status})` });
    db.prepare("UPDATE video_queue SET status = 'pending', error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(job.id);
    res.json({ id: job.id, status: 'pending' });
    processClipboardQueue();
});

// DELETE /api/clipboard/queue/:id — remove a job (and its downloaded file, if any)
app.delete('/api/clipboard/queue/:id', (req, res) => {
    const job = db.prepare('SELECT * FROM video_queue WHERE id = ?').get(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (job.status === 'downloading') return res.status(400).json({ error: 'Cannot delete a job that is currently downloading' });
    if (job.file_path && fs.existsSync(job.file_path)) {
        try { fs.unlinkSync(job.file_path); } catch (e) { console.error('[ClipboardQueue] Failed to delete file:', e.message); }
    }
    db.prepare('DELETE FROM video_queue WHERE id = ?').run(job.id);
    res.json({ success: true });
});

// DELETE /api/clipboard/queue — bulk clear finished jobs (default: done + failed; never touches pending/downloading)
app.delete('/api/clipboard/queue', (req, res) => {
    const { status } = req.query;
    const statuses = status ? [status] : ['done', 'failed'];
    if (statuses.some(s => s === 'pending' || s === 'downloading')) {
        return res.status(400).json({ error: 'Cannot bulk-clear pending or downloading jobs' });
    }
    const rows = db.prepare(`SELECT * FROM video_queue WHERE status IN (${statuses.map(() => '?').join(',')})`).all(...statuses);
    for (const job of rows) {
        if (job.file_path && fs.existsSync(job.file_path)) {
            try { fs.unlinkSync(job.file_path); } catch (e) { console.error('[ClipboardQueue] Failed to delete file:', e.message); }
        }
    }
    db.prepare(`DELETE FROM video_queue WHERE status IN (${statuses.map(() => '?').join(',')})`).run(...statuses);
    res.json({ success: true, cleared: rows.length });
});

// POST /api/clipboard/regenerate-key — rotate the x-api-key mobile apps must send
app.post('/api/clipboard/regenerate-key', (req, res) => {
    const newKey = randomUUID();
    setConfig('clipboardApiKey', newKey);
    res.json({ clipboardApiKey: newKey });
});

// Automation state - must be declared before any endpoint that uses them
const runningProfiles = new Set();
const processingProfiles = new Set();
const processingVideoIds = new Map(); // video_id -> profile.id currently processing that video
const manualBrowsers = new Map(); // profileId -> browserContext
const engagingProfiles = new Map(); // profileId -> { browser, stop: boolean }
const loggingInProfiles = new Map(); // profileId -> { browser, stop, stats }
const avatarChangingProfiles = new Set();
const addingFavoriteMusicProfiles = new Set(); // profileId set — prevents concurrent favorite music operations

/*
app.post('/api/upload_new_video', async (req, res) => {
    const { video_id, channel_id, profile_id, profile_name } = req.body;

    if (!video_id || !channel_id) {
        return res.status(400).json({ error: 'Both video_id and channel_id are required' });
    }

    // Find profile
    let profile = null;
    if (profile_id) {
        profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profile_id);
    } else if (profile_name) {
        profile = db.prepare('SELECT * FROM profiles WHERE name = ?').get(profile_name);
    }

    if (!profile) {
        // Fallback to channel_id lookup
        const profiles = db.prepare('SELECT * FROM profiles').all();
        profile = profiles.find(p => {
            if (!p.channel_ids) return false;
            const ids = p.channel_ids.split(',').map(id => id.trim());
            return ids.includes(channel_id.trim());
        });
    }

    if (!profile) {
        return res.status(404).json({ error: `No profile found managing channel ID: ${channel_id}` });
    }

    // Lock 1: Check if this exact video_id is already being processed
    if (processingVideoIds.has(video_id)) {
        console.log(`[${profile.name}] Duplicate request: video_id=${video_id} is already being processed.`);
        return res.status(400).json({ error: `Video ID '${video_id}' is already being processed. Please wait.` });
    }

    // Lock 2: Check if profile is already running automation or processing another video
    if (runningProfiles.has(profile.id) || processingProfiles.has(profile.id)) {
        return res.status(400).json({ error: `Profile '${profile.name}' is already running automation or processing a video` });
    }

    // Acquire both locks immediately
    processingVideoIds.set(video_id, profile.id);
    processingProfiles.add(profile.id);

    let downloadedFilePath = null;
    const activeProcesses = [];

    // Helper to spawn process safely
    const safeSpawn = (cmd, args, timeoutMs = 300000) => {
        const child = spawn(cmd, args);
        activeProcesses.push(child);

        let timeout = null;
        if (timeoutMs > 0) {
            timeout = setTimeout(() => {
                console.log(`[${profile.name}] Process '${cmd} ${args.join(' ')}' timed out after ${timeoutMs}ms. Killing it.`);
                try { child.kill('SIGKILL'); } catch (e) {}
            }, timeoutMs);
        }

        const cleanup = () => {
            if (timeout) clearTimeout(timeout);
            const idx = activeProcesses.indexOf(child);
            if (idx !== -1) activeProcesses.splice(idx, 1);
        };

        child.on('close', cleanup);
        child.on('error', cleanup);
        return child;
    };

    req.on('close', () => {
        if (activeProcesses.length > 0) {
            console.log(`[${profile.name}] Request closed/aborted. Killing ${activeProcesses.length} active process(es)...`);
            for (const child of activeProcesses) {
                try { child.kill('SIGKILL'); } catch (e) {}
            }
        }
    });

    try {

        // Determine destination folder
        const videoFolder = profile.video_folder || getConfig('videoFolder', UPLOADS_DIR);
        if (!fs.existsSync(videoFolder)) {
            fs.mkdirSync(videoFolder, { recursive: true });
        }

        // Ensure backgrounds folder exists
        const backgroundsFolder = path.join(__dirname, 'backgrounds');
        if (!fs.existsSync(backgroundsFolder)) {
            fs.mkdirSync(backgroundsFolder, { recursive: true });
        }

        // 1. Resolve the correct URL and Get Title
        const cookiesPath = path.join(__dirname, 'cookies.txt');
        const cookieArgs = fs.existsSync(cookiesPath) ? ['--cookies', cookiesPath] : [];

        let targetUrl = `https://youtube.com/shorts/${video_id}`;
        console.log(`[${profile.name}] Checking if video is a Short: ${targetUrl}`);
        
        let originalTitle = await new Promise((resolve) => {
            const child = safeSpawn('yt-dlp', ['--js-runtimes', `node:${process.execPath}`, '--get-title', '--no-playlist', ...cookieArgs, targetUrl]);
            let titleData = '';
            child.stdout.on('data', (data) => { titleData += data.toString(); });
            child.on('close', (code) => {
                if (code === 0 && titleData.trim()) resolve(titleData.trim());
                else resolve(null);
            });
            child.on('error', () => resolve(null));
        });

        if (!originalTitle) {
            // Fallback to long format
            targetUrl = `https://youtube.com/watch?v=${video_id}`;
            console.log(`[${profile.name}] Short not found. Falling back to Long video format: ${targetUrl}`);
            
            originalTitle = await new Promise((resolve) => {
                const child = safeSpawn('yt-dlp', ['--js-runtimes', `node:${process.execPath}`, '--get-title', '--no-playlist', ...cookieArgs, targetUrl]);
                let titleData = '';
                child.stdout.on('data', (data) => { titleData += data.toString(); });
                child.on('close', (code) => {
                    if (code === 0 && titleData.trim()) resolve(titleData.trim());
                    else resolve('video');
                });
                child.on('error', () => resolve('video'));
            });
        }

        console.log(`[${profile.name}] Original title retrieved: "${originalTitle}"`);
        const cleanTitle = sanitizeToAscii(originalTitle).substring(0, 80);
        const fileNameBase = cleanTitle || 'video';

        // Generate a 100% safe, clean ASCII filename containing original title
        const safeFileName = `${fileNameBase}_${Date.now()}_${randomUUID().slice(0, 8)}.mp4`;
        downloadedFilePath = path.join(videoFolder, safeFileName);

        console.log(`[${profile.name}] Starting yt-dlp download from: ${targetUrl} to: ${downloadedFilePath}`);

        // Download video using yt-dlp command line
        const downloadArgs = [
            '--js-runtimes', `node:${process.execPath}`,
            targetUrl,
            '-o', downloadedFilePath,
            '-f', 'bestvideo[height<=1080]+bestaudio/best/best',
            '--merge-output-format', 'mp4',
            '--no-playlist',
            ...cookieArgs
        ];

        await new Promise((resolve, reject) => {
            const child = safeSpawn('yt-dlp', downloadArgs);
            let stderrData = '';
            child.stdout.on('data', () => {}); // Consume stdout to prevent hanging
            child.stderr.on('data', (data) => { stderrData += data.toString(); });
            child.on('close', (code) => {
                if (code === 0) resolve();
                else reject(new Error(`yt-dlp exited with code ${code}. Stderr: ${stderrData}`));
            });
            child.on('error', (err) => { child.kill(); reject(err); });
        });

        console.log(`[${profile.name}] Video download complete via yt-dlp.`);

        // Check video duration - skip if less than 5 seconds
        let videoDuration = await new Promise((resolve) => {
            const ffprobe = safeSpawn('ffprobe', [
                '-v', 'error',
                '-show_entries', 'format=duration',
                '-of', 'default=noprint_wrappers=1:nokey=1',
                downloadedFilePath
            ]);
            let output = '';
            ffprobe.stdout.on('data', (data) => output += data.toString());
            ffprobe.on('close', () => {
                const dur = parseFloat(output.trim());
                resolve(isNaN(dur) ? 0 : dur);
            });
            ffprobe.on('error', () => resolve(0));
        });

        console.log(`[${profile.name}] Video duration: ${videoDuration.toFixed(2)}s`);

        if (videoDuration < 5.0) {
            console.log(`[${profile.name}] Video duration is under 5s (${videoDuration.toFixed(2)}s). Slowing down by factor 0.9.`);
            const speedFactor = 0.9;
            const slowedFilePath = downloadedFilePath.replace('.mp4', '_slowed.mp4');

            // Check if there is an audio stream to avoid mapping errors in ffmpeg
            const hasAudio = await new Promise((resolve) => {
                const ffprobe = safeSpawn('ffprobe', [
                    '-v', 'error',
                    '-select_streams', 'a',
                    '-show_entries', 'stream=codec_type',
                    '-of', 'csv=p=0',
                    downloadedFilePath
                ]);
                let output = '';
                ffprobe.stdout.on('data', (data) => output += data.toString());
                ffprobe.on('close', () => resolve(output.trim() === 'audio'));
                ffprobe.on('error', () => resolve(false));
            });

            const ffmpegArgs = [
                '-y',
                '-i', downloadedFilePath,
                '-filter_complex', hasAudio ? `[0:v]setpts=PTS/${speedFactor}[v];[0:a]atempo=${speedFactor}[a]` : `[0:v]setpts=PTS/${speedFactor}[v]`,
                '-map', '[v]'
            ];
            if (hasAudio) ffmpegArgs.push('-map', '[a]');
            ffmpegArgs.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', slowedFilePath);

            try {
                await new Promise((resolve, reject) => {
                    const ffmpegProcess = safeSpawn('ffmpeg', ffmpegArgs);
                    ffmpegProcess.on('close', (code) => {
                        if (code === 0) resolve(true);
                        else reject(new Error(`ffmpeg exited with code ${code}`));
                    });
                    ffmpegProcess.on('error', (err) => reject(err));
                });
                if (fs.existsSync(downloadedFilePath)) fs.unlinkSync(downloadedFilePath);
                fs.renameSync(slowedFilePath, downloadedFilePath);
                console.log(`[${profile.name}] Successfully slowed down video.`);
                
                // Re-measure duration
                videoDuration = await new Promise((resolve) => {
                    const ffprobe = safeSpawn('ffprobe', [
                        '-v', 'error',
                        '-show_entries', 'format=duration',
                        '-of', 'default=noprint_wrappers=1:nokey=1',
                        downloadedFilePath
                    ]);
                    let output = '';
                    ffprobe.stdout.on('data', (data) => output += data.toString());
                    ffprobe.on('close', () => {
                        const dur = parseFloat(output.trim());
                        resolve(isNaN(dur) ? 0 : dur);
                    });
                    ffprobe.on('error', () => resolve(0));
                });
                console.log(`[${profile.name}] Duration after slowing down: ${videoDuration.toFixed(2)}s`);
            } catch (err) {
                console.error(`[${profile.name}] Failed to slow down video:`, err.message);
                if (fs.existsSync(slowedFilePath)) {
                    try { fs.unlinkSync(slowedFilePath); } catch (e) {}
                }
            }
        }

        // If still under 5 seconds, pad it by appending a random slice of itself
        if (videoDuration < 5.0 && videoDuration > 0) {
            const neededDuration = 5.1 - videoDuration;
            console.log(`[${profile.name}] Video duration still under 5s (${videoDuration.toFixed(2)}s). Appending a random chunk of ${neededDuration.toFixed(2)}s.`);

            // Ensure needed duration does not exceed the video's actual duration (if it does, we will just slice the whole video)
            const sliceDuration = Math.min(neededDuration, videoDuration);
            // Choose a random start position for the slice
            const maxStart = Math.max(0, videoDuration - sliceDuration);
            const startPos = Math.random() * maxStart;

            const slicePath = downloadedFilePath.replace('.mp4', '_slice.mp4');
            const concatFilePath = downloadedFilePath.replace('.mp4', '_concat.mp4');
            const listFilePath = downloadedFilePath.replace('.mp4', '_list.txt');

            try {
                // Extract the slice
                await new Promise((resolve, reject) => {
                    const sliceArgs = [
                        '-y',
                        '-ss', startPos.toString(),
                        '-t', sliceDuration.toString(),
                        '-i', downloadedFilePath,
                        '-c', 'copy',
                        slicePath
                    ];
                    const child = safeSpawn('ffmpeg', sliceArgs);
                    child.on('close', (code) => {
                        if (code === 0) resolve();
                        else reject(new Error(`Extract slice exited with code ${code}`));
                    });
                    child.on('error', reject);
                });

                // Generate concat list file. ffmpeg concat filter/demuxer requires full paths or relative to execution directory.
                // We use paths safe for windows/ffmpeg.
                const fileContent = `file '${downloadedFilePath.replace(/\\/g, '/')}'\nfile '${slicePath.replace(/\\/g, '/')}'\n`;
                fs.writeFileSync(listFilePath, fileContent);

                // Concatenate original and slice
                await new Promise((resolve, reject) => {
                    const concatArgs = [
                        '-y',
                        '-f', 'concat',
                        '-safe', '0',
                        '-i', listFilePath,
                        '-c', 'copy',
                        concatFilePath
                    ];
                    const child = safeSpawn('ffmpeg', concatArgs);
                    child.on('close', (code) => {
                        if (code === 0) resolve();
                        else reject(new Error(`Concat exited with code ${code}`));
                    });
                    child.on('error', reject);
                });

                // Clean up and swap files
                if (fs.existsSync(downloadedFilePath)) fs.unlinkSync(downloadedFilePath);
                fs.renameSync(concatFilePath, downloadedFilePath);
                console.log(`[${profile.name}] Successfully padded video to over 5s.`);

                // Re-measure final duration
                videoDuration = await new Promise((resolve) => {
                    const ffprobe = safeSpawn('ffprobe', [
                        '-v', 'error',
                        '-show_entries', 'format=duration',
                        '-of', 'default=noprint_wrappers=1:nokey=1',
                        downloadedFilePath
                    ]);
                    let output = '';
                    ffprobe.stdout.on('data', (data) => output += data.toString());
                    ffprobe.on('close', () => {
                        const dur = parseFloat(output.trim());
                        resolve(isNaN(dur) ? 0 : dur);
                    });
                    ffprobe.on('error', () => resolve(0));
                });
                console.log(`[${profile.name}] Final video duration: ${videoDuration.toFixed(2)}s`);

            } catch (err) {
                console.error(`[${profile.name}] Failed to pad video:`, err.message);
                if (fs.existsSync(concatFilePath)) {
                    try { fs.unlinkSync(concatFilePath); } catch (e) {}
                }
            } finally {
                // Clean up temporary files
                if (fs.existsSync(slicePath)) {
                    try { fs.unlinkSync(slicePath); } catch (e) {}
                }
                if (fs.existsSync(listFilePath)) {
                    try { fs.unlinkSync(listFilePath); } catch (e) {}
                }
            }
        }

        // Re-fetch profile to get the latest settings in case the user changed them during a long download
        const latestProfile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profile.id);
        if (latestProfile) profile = latestProfile;

        // Check if render is needed based on profile configuration
        let forceUploadAll = false;
        if (profile.render_video_long !== 0 && profile.render_video_long !== undefined) {
            console.log(`[${profile.name}] Starting long render pipeline (render-then-upload per segment)...`);
            const pythonBinary = process.platform === 'win32' ? 'python' : 'python3';

            // Step 1: Get video info (duration + segment count) without rendering
            const videoInfo = await new Promise((resolve) => {
                const child = safeSpawn(pythonBinary, [
                    path.join(__dirname, 'render_long.py'),
                    '--video', downloadedFilePath,
                    '--title', originalTitle || 'Video',
                    '--info-only'
                ]);
                let out = '';
                child.stdout.on('data', d => out += d.toString());
                child.stderr.on('data', d => console.error(`[${profile.name}][render_long info stderr] ${d.toString().trim()}`));
                child.on('close', () => {
                    const info = {};
                    out.split('\n').forEach(line => {
                        const [key, val] = line.trim().split(':');
                        if (key === 'DURATION') info.totalDuration = parseFloat(val);
                        if (key === 'NUM_SEGMENTS') info.numSegments = parseInt(val);
                        if (key === 'SEGMENT_DURATION') info.segmentDuration = parseFloat(val);
                    });
                    resolve(info);
                });
                child.on('error', err => {
                    console.error(`[${profile.name}] render_long.py info error:`, err.message);
                    resolve({});
                });
            });

            const totalDuration = videoInfo.totalDuration || 0;
            const numSegments = videoInfo.numSegments || 1;
            const segmentDuration = videoInfo.segmentDuration || 120;
            const baseName = path.basename(downloadedFilePath, path.extname(downloadedFilePath));

            console.log(`[${profile.name}] Video: ${totalDuration.toFixed(1)}s → ${numSegments} segment(s), ${segmentDuration}s each`);

            // Respond to client BEFORE starting the long render+upload process
            res.json({
                success: true,
                message: `Video downloaded. Starting render+upload for ${numSegments} segment(s)...`,
                profile: profile.name,
                profileId: profile.id,
                filePath: downloadedFilePath
            });

            // Run render+upload in background (do not await — already responded)
            (async () => {
                try {
                    for (let i = 0; i < numSegments; i++) {
                        const startTime = i * segmentDuration;
                        const duration = Math.min(segmentDuration, totalDuration - startTime);
                        const outputFile = path.join(videoFolder, `${baseName}_part${i + 1}.mp4`);

                        console.log(`[${profile.name}] Rendering segment ${i + 1}/${numSegments}: ${outputFile}`);

                        // Render single segment
                        await new Promise((resolve) => {
                            const child = safeSpawn(pythonBinary, [
                                path.join(__dirname, 'render_long.py'),
                                '--video', downloadedFilePath,
                                '--title', originalTitle || 'Video',
                                '--start-time', String(startTime),
                                '--duration', String(duration),
                                '--output', outputFile
                            ]);
                            child.stdout.on('data', d => console.log(`[${profile.name}][render_long] ${d.toString().trim()}`));
                            child.stderr.on('data', d => console.error(`[${profile.name}][render_long stderr] ${d.toString().trim()}`));
                            child.on('close', (code) => {
                                if (code !== 0) console.warn(`[${profile.name}] Segment ${i + 1} render exited with code ${code}`);
                                resolve();
                            });
                            child.on('error', (err) => {
                                console.error(`[${profile.name}] Segment ${i + 1} spawn error:`, err.message);
                                resolve();
                            });
                        });

                        // Check if output file was created
                        if (!fs.existsSync(outputFile)) {
                            console.error(`[${profile.name}] Segment ${i + 1} output not found, skipping upload for this part.`);
                            continue;
                        }

                        console.log(`[${profile.name}] Segment ${i + 1} rendered. Uploading immediately...`);

                        // Upload this single segment immediately (opens and closes browser each time)
                        await runSingleProfile(profile, false, 0, false, outputFile);

                        console.log(`[${profile.name}] Segment ${i + 1}/${numSegments} upload done.`);
                    }

                    // Delete original downloaded video after all segments are done
                    if (fs.existsSync(downloadedFilePath)) {
                        fs.unlinkSync(downloadedFilePath);
                        console.log(`[${profile.name}] Original video deleted after all segments processed.`);
                    }
                } catch (bgErr) {
                    console.error(`[${profile.name}] Background render+upload error:`, bgErr.message);
                }
            })();

            // Skip the rest of the handler (already responded and launched background job)
            return;

        } else if (profile.render_concat_video !== 0 && profile.render_concat_video !== undefined) {
            const renderedFilePath = path.join(videoFolder, `rendered_${safeFileName}`);
            console.log(`[${profile.name}] Starting concat render: ${downloadedFilePath} -> ${renderedFilePath}`);

            const pythonBinary = process.platform === 'win32' ? 'python' : 'python3';
            const concatVideosFolder = path.join(__dirname, '..', 'concat_videos');

            if (!fs.existsSync(concatVideosFolder)) {
                fs.mkdirSync(concatVideosFolder, { recursive: true });
            }

            const concatArgs = [
                path.join(__dirname, 'concat.py'),
                '--video', downloadedFilePath,
                '--concat-dir', concatVideosFolder,
                '--output', renderedFilePath
            ];

            await new Promise((resolve, reject) => {
                const child = safeSpawn(pythonBinary, concatArgs);
                let stdoutData = '';
                let stderrData = '';
                child.stdout.on('data', (data) => stdoutData += data.toString());
                child.stderr.on('data', (data) => stderrData += data.toString());
                child.on('close', (code) => {
                    if (code === 0) resolve();
                    else reject(new Error(`concat.py exited with code ${code}. Stderr: ${stderrData}`));
                });
                child.on('error', (err) => { child.kill(); reject(err); });
            });

            console.log(`[${profile.name}] Concat render complete. Replacing original downloaded video file...`);
            if (fs.existsSync(downloadedFilePath)) fs.unlinkSync(downloadedFilePath);
            fs.renameSync(renderedFilePath, downloadedFilePath);
            console.log(`[${profile.name}] Video fully replaced with concat-rendered version.`);
        } else if (profile.needs_render !== 0) {
            const renderedFilePath = path.join(videoFolder, `rendered_${safeFileName}`);
            console.log(`[${profile.name}] Starting render pipeline via render.py: ${downloadedFilePath} -> ${renderedFilePath}`);

            const pythonBinary = process.platform === 'win32' ? 'python' : 'python3';
            const renderArgs = [
                path.join(__dirname, 'render.py'),
                '--video', downloadedFilePath,
                '--backgrounds', backgroundsFolder,
                '--output', renderedFilePath
            ];

            await new Promise((resolve, reject) => {
                const child = safeSpawn(pythonBinary, renderArgs);
                let stdoutData = '';
                let stderrData = '';
                child.stdout.on('data', (data) => stdoutData += data.toString());
                child.stderr.on('data', (data) => stderrData += data.toString());
                child.on('close', (code) => {
                    if (code === 0) resolve();
                    else reject(new Error(`render.py exited with code ${code}. Stderr: ${stderrData}`));
                });
                child.on('error', (err) => { child.kill(); reject(err); });
            });

            console.log(`[${profile.name}] Render complete. Replacing original downloaded video file...`);
            if (fs.existsSync(downloadedFilePath)) fs.unlinkSync(downloadedFilePath);
            fs.renameSync(renderedFilePath, downloadedFilePath);
            console.log(`[${profile.name}] Video fully replaced with bypass-rendered version.`);
        } else {
            console.log(`[${profile.name}] Bypass Render is enabled for this profile. Skipping render pipeline.`);
        }

        // Respond immediately before triggering the browser automation
        res.json({
            success: true,
            message: 'Video downloaded and processed. Upload automation starting...',
            profile: profile.name,
            profileId: profile.id,
            filePath: downloadedFilePath
        });

        // Trigger upload in background AFTER responding
        // processingProfiles lock is released only here - after download+render is fully done
        // runSingleProfile will manage runningProfiles internally
        console.log(`[${profile.name}] Triggering runSingleProfile now (forceUploadAll=${forceUploadAll})...`);
        runSingleProfile(profile, false, 0, forceUploadAll);

    } catch (error) {
        console.error('Error in /api/upload_new_video:', error.message);
        // Clean up partially downloaded file if it exists
        if (downloadedFilePath && fs.existsSync(downloadedFilePath)) {
            try { fs.unlinkSync(downloadedFilePath); } catch (e) {}
        }
        // Only send error response if headers not sent yet
        if (!res.headersSent) {
            res.status(500).json({ error: `Failed to process video: ${error.message}` });
        }
    } finally {
        // Always release both locks when download+render phase is done
        processingProfiles.delete(profile.id);
        processingVideoIds.delete(video_id);
        console.log(`[${profile.name}] Processing lock released for video_id=${video_id}`);
    }
});
*/

app.post('/api/upload-profile', async (req, res) => {
    const { profile_name, video_url } = req.body;

    if (!profile_name) {
        return res.status(400).json({ error: 'profile_name is required' });
    }

    // Find profile by name
    const profile = db.prepare('SELECT * FROM profiles WHERE name = ?').get(profile_name);
    if (!profile) {
        return res.status(404).json({ error: `Profile not found: ${profile_name}` });
    }

    // Lock: Check if profile is already running automation or processing
    if (runningProfiles.has(profile.id) || processingProfiles.has(profile.id)) {
        return res.status(400).json({ error: `Profile '${profile.name}' is already running automation or processing a video` });
    }

    // Acquire lock
    processingProfiles.add(profile.id);

    let downloadedFilePath = null;
    const activeProcesses = [];

    const safeSpawn = (cmd, args, timeoutMs = 300000) => {
        const child = spawn(cmd, args);
        activeProcesses.push(child);

        let timeout = null;
        if (timeoutMs > 0) {
            timeout = setTimeout(() => {
                console.log(`[${profile.name}] Process '${cmd} ${args.join(' ')}' timed out after ${timeoutMs}ms. Killing it.`);
                try { child.kill('SIGKILL'); } catch (e) {}
            }, timeoutMs);
        }

        const cleanup = () => {
            if (timeout) clearTimeout(timeout);
            const idx = activeProcesses.indexOf(child);
            if (idx !== -1) activeProcesses.splice(idx, 1);
        };

        child.on('close', cleanup);
        child.on('error', cleanup);
        return child;
    };

    req.on('close', () => {
        if (activeProcesses.length > 0) {
            console.log(`[${profile.name}] Request closed/aborted. Killing ${activeProcesses.length} active process(es)...`);
            for (const child of activeProcesses) {
                try { child.kill('SIGKILL'); } catch (e) {}
            }
        }
    });

    try {
        // Determine destination folder
        const videoFolder = profile.video_folder || getConfig('videoFolder', UPLOADS_DIR);
        if (!fs.existsSync(videoFolder)) {
            fs.mkdirSync(videoFolder, { recursive: true });
        }

        // Ensure backgrounds folder exists (for render pipeline)
        const backgroundsFolder = path.join(__dirname, 'backgrounds');
        if (!fs.existsSync(backgroundsFolder)) {
            fs.mkdirSync(backgroundsFolder, { recursive: true });
        }

        // Detect if the URL is a YouTube link
        const isYouTube = /(?:youtube\.com\/(?:shorts\/|watch\?v=|embed\/|v\/)|youtu\.be\/)/.test(video_url);

        let baseName = 'video';
        const fileExt = '.mp4';
        let safeFileName;

        if (!video_url) {
            // --- No video_url: pick a video from the profile's upload folder ---
            const videoFiles = fs.readdirSync(videoFolder).filter(f => {
                const ext = path.extname(f).toLowerCase();
                return ['.mp4', '.mov', '.avi', '.mkv', '.webm'].includes(ext);
            });

            if (videoFiles.length === 0) {
                throw new Error(`No video files found in folder: ${videoFolder}`);
            }

            // Pick the first available video
            const pickedFile = videoFiles[0];
            downloadedFilePath = path.join(videoFolder, pickedFile);
            const pickedExt = path.extname(pickedFile);
            baseName = path.basename(pickedFile, pickedExt);
            safeFileName = pickedFile;
            console.log(`[${profile.name}] No video_url provided. Using local video: ${downloadedFilePath}`);

        } else if (isYouTube) {
            // --- YouTube download via yt-dlp ---
            // Extract video_id from URL
            const ytMatch = video_url.match(/(?:youtube\.com\/(?:shorts\/|watch\?v=|embed\/|v\/)|youtu\.be\/)([a-zA-Z0-9_-]+)/);
            const videoId = ytMatch ? ytMatch[1] : null;

            const cookiesPath = path.join(__dirname, 'cookies.txt');
            const cookieArgs = fs.existsSync(cookiesPath) ? ['--cookies', cookiesPath] : [];

            // Try Shorts format first, then fallback to long format
            let targetUrl = videoId ? `https://youtube.com/shorts/${videoId}` : video_url;
            console.log(`[${profile.name}] YouTube detected. Checking if video is a Short: ${targetUrl}`);

            let originalTitle = await new Promise((resolve) => {
                const child = safeSpawn('yt-dlp', ['--js-runtimes', `node:${process.execPath}`, '--get-title', '--no-playlist', ...cookieArgs, targetUrl]);
                let titleData = '';
                child.stdout.on('data', (data) => { titleData += data.toString(); });
                child.on('close', (code) => {
                    if (code === 0 && titleData.trim()) resolve(titleData.trim());
                    else resolve(null);
                });
                child.on('error', () => resolve(null));
            });

            if (!originalTitle && videoId) {
                targetUrl = `https://youtube.com/watch?v=${videoId}`;
                console.log(`[${profile.name}] Short not found. Falling back to Long video format: ${targetUrl}`);
                originalTitle = await new Promise((resolve) => {
                    const child = safeSpawn('yt-dlp', ['--js-runtimes', `node:${process.execPath}`, '--get-title', '--no-playlist', ...cookieArgs, targetUrl]);
                    let titleData = '';
                    child.stdout.on('data', (data) => { titleData += data.toString(); });
                    child.on('close', (code) => {
                        if (code === 0 && titleData.trim()) resolve(titleData.trim());
                        else resolve('video');
                    });
                    child.on('error', () => resolve('video'));
                });
            }

            console.log(`[${profile.name}] Original title: "${originalTitle}"`);
            const cleanTitle = sanitizeToAscii(originalTitle || 'video').substring(0, 80);
            baseName = cleanTitle || 'video';
            safeFileName = `${baseName}_${Date.now()}_${randomUUID().slice(0, 8)}${fileExt}`;
            downloadedFilePath = path.join(videoFolder, safeFileName);

            console.log(`[${profile.name}] Starting yt-dlp download to: ${downloadedFilePath}`);

            const downloadArgs = [
                '--js-runtimes', `node:${process.execPath}`,
                targetUrl,
                '-o', downloadedFilePath,
                '-f', 'bestvideo[height<=1080]+bestaudio/best/best',
                '--merge-output-format', 'mp4',
                '--no-playlist',
                ...cookieArgs
            ];

            await new Promise((resolve, reject) => {
                const child = safeSpawn('yt-dlp', downloadArgs);
                let stderrData = '';
                child.stdout.on('data', () => {});
                child.stderr.on('data', (data) => { stderrData += data.toString(); });
                child.on('close', (code) => {
                    if (code === 0) resolve();
                    else reject(new Error(`yt-dlp exited with code ${code}. Stderr: ${stderrData}`));
                });
                child.on('error', (err) => { child.kill(); reject(err); });
            });

            console.log(`[${profile.name}] YouTube download complete via yt-dlp.`);

        } else {
            // --- Direct URL download via HTTP stream (R2, etc.) ---
            const urlBasename = path.basename(new URL(video_url).pathname) || 'video.mp4';
            const ext = path.extname(urlBasename).toLowerCase();
            baseName = path.basename(urlBasename, ext) || 'video';
            safeFileName = `${baseName}_${Date.now()}_${randomUUID().slice(0, 8)}${ext || fileExt}`;
            downloadedFilePath = path.join(videoFolder, safeFileName);

            console.log(`[${profile.name}] Direct URL detected. Downloading via HTTP from: ${video_url} to: ${downloadedFilePath}`);

            const httpResponse = await axios({
                method: 'GET',
                url: video_url,
                responseType: 'stream',
                timeout: 600000, // 10 min timeout for large files
            });

            const writer = fs.createWriteStream(downloadedFilePath);
            httpResponse.data.pipe(writer);

            await new Promise((resolve, reject) => {
                writer.on('finish', resolve);
                writer.on('error', (err) => {
                    console.error(`[${profile.name}] Write stream error:`, err.message);
                    reject(err);
                });
                httpResponse.data.on('error', (err) => {
                    console.error(`[${profile.name}] Download stream error:`, err.message);
                    reject(err);
                });
            });

            console.log(`[${profile.name}] HTTP download complete.`);
        }

        // Check video duration - skip if less than 5 seconds
        let videoDuration = await new Promise((resolve) => {
            const ffprobe = safeSpawn('ffprobe', [
                '-v', 'error',
                '-show_entries', 'format=duration',
                '-of', 'default=noprint_wrappers=1:nokey=1',
                downloadedFilePath
            ]);
            let output = '';
            ffprobe.stdout.on('data', (data) => output += data.toString());
            ffprobe.on('close', () => {
                const dur = parseFloat(output.trim());
                resolve(isNaN(dur) ? 0 : dur);
            });
            ffprobe.on('error', () => resolve(0));
        });

        console.log(`[${profile.name}] Video duration: ${videoDuration.toFixed(2)}s`);

        if (videoDuration < 5.0) {
            console.log(`[${profile.name}] Video duration is under 5s (${videoDuration.toFixed(2)}s). Slowing down by factor 0.9.`);
            const speedFactor = 0.9;
            const slowedFilePath = downloadedFilePath.replace('.mp4', '_slowed.mp4');

            // Check if there is an audio stream
            const hasAudio = await new Promise((resolve) => {
                const ffprobe = safeSpawn('ffprobe', [
                    '-v', 'error',
                    '-select_streams', 'a',
                    '-show_entries', 'stream=codec_type',
                    '-of', 'csv=p=0',
                    downloadedFilePath
                ]);
                let output = '';
                ffprobe.stdout.on('data', (data) => output += data.toString());
                ffprobe.on('close', () => resolve(output.trim() === 'audio'));
                ffprobe.on('error', () => resolve(false));
            });

            const ffmpegArgs = [
                '-y',
                '-i', downloadedFilePath,
                '-filter_complex', hasAudio ? `[0:v]setpts=PTS/${speedFactor}[v];[0:a]atempo=${speedFactor}[a]` : `[0:v]setpts=PTS/${speedFactor}[v]`,
                '-map', '[v]'
            ];
            if (hasAudio) ffmpegArgs.push('-map', '[a]');
            ffmpegArgs.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', slowedFilePath);

            try {
                await new Promise((resolve, reject) => {
                    const ffmpegProcess = safeSpawn('ffmpeg', ffmpegArgs);
                    ffmpegProcess.on('close', (code) => {
                        if (code === 0) resolve(true);
                        else reject(new Error(`ffmpeg exited with code ${code}`));
                    });
                    ffmpegProcess.on('error', (err) => reject(err));
                });
                if (fs.existsSync(downloadedFilePath)) fs.unlinkSync(downloadedFilePath);
                fs.renameSync(slowedFilePath, downloadedFilePath);
                console.log(`[${profile.name}] Successfully slowed down video.`);

                // Re-measure duration
                videoDuration = await new Promise((resolve) => {
                    const ffprobe = safeSpawn('ffprobe', [
                        '-v', 'error',
                        '-show_entries', 'format=duration',
                        '-of', 'default=noprint_wrappers=1:nokey=1',
                        downloadedFilePath
                    ]);
                    let output = '';
                    ffprobe.stdout.on('data', (data) => output += data.toString());
                    ffprobe.on('close', () => {
                        const dur = parseFloat(output.trim());
                        resolve(isNaN(dur) ? 0 : dur);
                    });
                    ffprobe.on('error', () => resolve(0));
                });
                console.log(`[${profile.name}] Duration after slowing down: ${videoDuration.toFixed(2)}s`);
            } catch (err) {
                console.error(`[${profile.name}] Failed to slow down video:`, err.message);
                if (fs.existsSync(slowedFilePath)) {
                    try { fs.unlinkSync(slowedFilePath); } catch (e) {}
                }
            }
        }

        // If still under 5 seconds, pad it by appending a random slice of itself
        if (videoDuration < 5.0 && videoDuration > 0) {
            const neededDuration = 5.1 - videoDuration;
            console.log(`[${profile.name}] Video duration still under 5s (${videoDuration.toFixed(2)}s). Appending a random chunk of ${neededDuration.toFixed(2)}s.`);

            const sliceDuration = Math.min(neededDuration, videoDuration);
            const maxStart = Math.max(0, videoDuration - sliceDuration);
            const startPos = Math.random() * maxStart;

            const slicePath = downloadedFilePath.replace('.mp4', '_slice.mp4');
            const concatFilePath = downloadedFilePath.replace('.mp4', '_concat.mp4');
            const listFilePath = downloadedFilePath.replace('.mp4', '_list.txt');

            try {
                // Extract the slice
                await new Promise((resolve, reject) => {
                    const sliceArgs = [
                        '-y',
                        '-ss', startPos.toString(),
                        '-t', sliceDuration.toString(),
                        '-i', downloadedFilePath,
                        '-c', 'copy',
                        slicePath
                    ];
                    const child = safeSpawn('ffmpeg', sliceArgs);
                    child.on('close', (code) => {
                        if (code === 0) resolve();
                        else reject(new Error(`Extract slice exited with code ${code}`));
                    });
                    child.on('error', reject);
                });

                // Generate concat list file
                const fileContent = `file '${downloadedFilePath.replace(/\\/g, '/')}'\nfile '${slicePath.replace(/\\/g, '/')}'\n`;
                fs.writeFileSync(listFilePath, fileContent);

                // Concatenate original and slice
                await new Promise((resolve, reject) => {
                    const concatArgs = [
                        '-y',
                        '-f', 'concat',
                        '-safe', '0',
                        '-i', listFilePath,
                        '-c', 'copy',
                        concatFilePath
                    ];
                    const child = safeSpawn('ffmpeg', concatArgs);
                    child.on('close', (code) => {
                        if (code === 0) resolve();
                        else reject(new Error(`Concat exited with code ${code}`));
                    });
                    child.on('error', reject);
                });

                // Clean up and swap files
                if (fs.existsSync(downloadedFilePath)) fs.unlinkSync(downloadedFilePath);
                fs.renameSync(concatFilePath, downloadedFilePath);
                console.log(`[${profile.name}] Successfully padded video to over 5s.`);

                // Re-measure final duration
                videoDuration = await new Promise((resolve) => {
                    const ffprobe = safeSpawn('ffprobe', [
                        '-v', 'error',
                        '-show_entries', 'format=duration',
                        '-of', 'default=noprint_wrappers=1:nokey=1',
                        downloadedFilePath
                    ]);
                    let output = '';
                    ffprobe.stdout.on('data', (data) => output += data.toString());
                    ffprobe.on('close', () => {
                        const dur = parseFloat(output.trim());
                        resolve(isNaN(dur) ? 0 : dur);
                    });
                    ffprobe.on('error', () => resolve(0));
                });
                console.log(`[${profile.name}] Final video duration: ${videoDuration.toFixed(2)}s`);

            } catch (err) {
                console.error(`[${profile.name}] Failed to pad video:`, err.message);
                if (fs.existsSync(concatFilePath)) {
                    try { fs.unlinkSync(concatFilePath); } catch (e) {}
                }
            } finally {
                // Clean up temporary files
                if (fs.existsSync(slicePath)) {
                    try { fs.unlinkSync(slicePath); } catch (e) {}
                }
                if (fs.existsSync(listFilePath)) {
                    try { fs.unlinkSync(listFilePath); } catch (e) {}
                }
            }
        }

        // Re-fetch profile to get the latest settings
        const latestProfile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profile.id);
        const currentProfile = latestProfile || profile;

        // Check if render is needed based on profile configuration
        if (currentProfile.render_video_long !== 0 && currentProfile.render_video_long !== undefined) {
            console.log(`[${currentProfile.name}] Starting long render pipeline (render-then-upload per segment)...`);
            const pythonBinary = process.platform === 'win32' ? 'python' : 'python3';

            // Step 1: Get video info (duration + segment count) without rendering
            const videoInfo = await new Promise((resolve) => {
                const child = safeSpawn(pythonBinary, [
                    path.join(__dirname, 'render_long.py'),
                    '--video', downloadedFilePath,
                    '--title', baseName,
                    '--info-only'
                ]);
                let out = '';
                child.stdout.on('data', d => out += d.toString());
                child.stderr.on('data', d => console.error(`[${currentProfile.name}][render_long info stderr] ${d.toString().trim()}`));
                child.on('close', () => {
                    const info = {};
                    out.split('\n').forEach(line => {
                        const [key, val] = line.trim().split(':');
                        if (key === 'DURATION') info.totalDuration = parseFloat(val);
                        if (key === 'NUM_SEGMENTS') info.numSegments = parseInt(val);
                        if (key === 'SEGMENT_DURATION') info.segmentDuration = parseFloat(val);
                    });
                    resolve(info);
                });
                child.on('error', err => {
                    console.error(`[${currentProfile.name}] render_long.py info error:`, err.message);
                    resolve({});
                });
            });

            const totalDuration = videoInfo.totalDuration || 0;
            const numSegments = videoInfo.numSegments || 1;
            const segmentDuration = videoInfo.segmentDuration || 120;

            console.log(`[${currentProfile.name}] Video: ${totalDuration.toFixed(1)}s → ${numSegments} segment(s), ${segmentDuration}s each`);

            // Respond to client BEFORE starting the long render+upload process
            res.json({
                success: true,
                message: `Video downloaded. Starting render+upload for ${numSegments} segment(s)...`,
                profile: currentProfile.name,
                profileId: currentProfile.id,
                filePath: downloadedFilePath
            });

            // Run render+upload in background
            (async () => {
                try {
                    for (let i = 0; i < numSegments; i++) {
                        const startTime = i * segmentDuration;
                        const duration = Math.min(segmentDuration, totalDuration - startTime);
                        const outputFile = path.join(videoFolder, `${baseName}_part${i + 1}.mp4`);

                        console.log(`[${currentProfile.name}] Rendering segment ${i + 1}/${numSegments}: ${outputFile}`);

                        // Render single segment
                        await new Promise((resolve) => {
                            const child = safeSpawn(pythonBinary, [
                                path.join(__dirname, 'render_long.py'),
                                '--video', downloadedFilePath,
                                '--title', baseName,
                                '--start-time', String(startTime),
                                '--duration', String(duration),
                                '--output', outputFile
                            ]);
                            child.stdout.on('data', d => console.log(`[${currentProfile.name}][render_long] ${d.toString().trim()}`));
                            child.stderr.on('data', d => console.error(`[${currentProfile.name}][render_long stderr] ${d.toString().trim()}`));
                            child.on('close', (code) => {
                                if (code !== 0) console.warn(`[${currentProfile.name}] Segment ${i + 1} render exited with code ${code}`);
                                resolve();
                            });
                            child.on('error', (err) => {
                                console.error(`[${currentProfile.name}] Segment ${i + 1} spawn error:`, err.message);
                                resolve();
                            });
                        });

                        // Check if output file was created
                        if (!fs.existsSync(outputFile)) {
                            console.error(`[${currentProfile.name}] Segment ${i + 1} output not found, skipping upload for this part.`);
                            continue;
                        }

                        console.log(`[${currentProfile.name}] Segment ${i + 1} rendered. Uploading immediately...`);

                        // Upload this single segment immediately
                        await runSingleProfile(currentProfile, false, 0, false, outputFile);

                        console.log(`[${currentProfile.name}] Segment ${i + 1}/${numSegments} upload done.`);
                    }

                    // Delete original downloaded video after all segments are done
                    if (fs.existsSync(downloadedFilePath)) {
                        fs.unlinkSync(downloadedFilePath);
                        console.log(`[${currentProfile.name}] Original video deleted after all segments processed.`);
                    }
                } catch (bgErr) {
                    console.error(`[${currentProfile.name}] Background render+upload error:`, bgErr.message);
                }
            })();

            // Skip the rest of the handler (already responded and launched background job)
            return;

        } else if (currentProfile.render_concat_video !== 0 && currentProfile.render_concat_video !== undefined) {
            const renderedFilePath = path.join(videoFolder, `rendered_${safeFileName}`);
            console.log(`[${currentProfile.name}] Starting concat render: ${downloadedFilePath} -> ${renderedFilePath}`);

            const pythonBinary = process.platform === 'win32' ? 'python' : 'python3';
            const concatVideosFolder = path.join(__dirname, '..', 'concat_videos');

            if (!fs.existsSync(concatVideosFolder)) {
                fs.mkdirSync(concatVideosFolder, { recursive: true });
            }

            const concatArgs = [
                path.join(__dirname, 'concat.py'),
                '--video', downloadedFilePath,
                '--concat-dir', concatVideosFolder,
                '--output', renderedFilePath
            ];

            await new Promise((resolve, reject) => {
                const child = safeSpawn(pythonBinary, concatArgs);
                let stdoutData = '';
                let stderrData = '';
                child.stdout.on('data', (data) => stdoutData += data.toString());
                child.stderr.on('data', (data) => stderrData += data.toString());
                child.on('close', (code) => {
                    if (code === 0) resolve();
                    else reject(new Error(`concat.py exited with code ${code}. Stderr: ${stderrData}`));
                });
                child.on('error', (err) => { child.kill(); reject(err); });
            });

            console.log(`[${currentProfile.name}] Concat render complete. Replacing original downloaded video file...`);
            if (fs.existsSync(downloadedFilePath)) fs.unlinkSync(downloadedFilePath);
            fs.renameSync(renderedFilePath, downloadedFilePath);
            console.log(`[${currentProfile.name}] Video fully replaced with concat-rendered version.`);
        } else if (currentProfile.needs_render !== 0) {
            const renderedFilePath = path.join(videoFolder, `rendered_${safeFileName}`);
            console.log(`[${currentProfile.name}] Starting render pipeline via render.py: ${downloadedFilePath} -> ${renderedFilePath}`);

            const pythonBinary = process.platform === 'win32' ? 'python' : 'python3';
            const renderArgs = [
                path.join(__dirname, 'render.py'),
                '--video', downloadedFilePath,
                '--backgrounds', backgroundsFolder,
                '--output', renderedFilePath
            ];

            await new Promise((resolve, reject) => {
                const child = safeSpawn(pythonBinary, renderArgs);
                let stdoutData = '';
                let stderrData = '';
                child.stdout.on('data', (data) => stdoutData += data.toString());
                child.stderr.on('data', (data) => stderrData += data.toString());
                child.on('close', (code) => {
                    if (code === 0) resolve();
                    else reject(new Error(`render.py exited with code ${code}. Stderr: ${stderrData}`));
                });
                child.on('error', (err) => { child.kill(); reject(err); });
            });

            console.log(`[${currentProfile.name}] Render complete. Replacing original downloaded video file...`);
            if (fs.existsSync(downloadedFilePath)) fs.unlinkSync(downloadedFilePath);
            fs.renameSync(renderedFilePath, downloadedFilePath);
            console.log(`[${currentProfile.name}] Video fully replaced with bypass-rendered version.`);
        } else {
            console.log(`[${currentProfile.name}] Bypass Render is enabled for this profile. Skipping render pipeline.`);
        }

        // Respond immediately before triggering the browser automation
        res.json({
            success: true,
            message: 'Video downloaded and processed. Upload automation starting...',
            profile: currentProfile.name,
            profileId: currentProfile.id,
            filePath: downloadedFilePath
        });

        // Trigger upload in background AFTER responding
        console.log(`[${currentProfile.name}] Triggering runSingleProfile now...`);
        runSingleProfile(currentProfile, false, 0, false, downloadedFilePath);

    } catch (error) {
        console.error(`Error in /api/upload-profile:`, error.message);
        // Clean up partially downloaded file if it exists
        if (downloadedFilePath && fs.existsSync(downloadedFilePath)) {
            try { fs.unlinkSync(downloadedFilePath); } catch (e) {}
        }
        // Only send error response if headers not sent yet
        if (!res.headersSent) {
            res.status(500).json({ error: `Failed to process video: ${error.message}` });
        }
    } finally {
        // Always release lock
        processingProfiles.delete(profile.id);
        console.log(`[${profile.name}] Processing lock released for upload-profile`);
    }
});

// Automation Trigger (declarations moved to before /api/upload_new_video)


let currentBatchSession = null;

app.get('/api/batch-status', (req, res) => {
    res.json(currentBatchSession || { status: 'idle' });
});

app.post('/api/batch-status/dismiss', (req, res) => {
    currentBatchSession = null;
    res.json({ status: 'dismissed' });
});

app.post('/api/start', async (req, res) => {
    const { profileId, profileIds, runMode, limitUploads, uploadLimitCount } = req.body;

    if (profileId) {
        const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
        if (!profile) return res.status(404).json({ error: 'Profile not found' });
        if (runningProfiles.has(profileId) || processingProfiles.has(profileId)) return res.status(400).json({ error: 'Profile already running or processing a video' });

        runSingleProfile(profile, !!limitUploads, Number(uploadLimitCount) || 0);
        return res.json({ status: 'started', profile: profile.name });
    } else {
        const allRows = db.prepare('SELECT * FROM profiles').all();
        let profiles = allRows;
        if (Array.isArray(profileIds) && profileIds.length > 0) {
            const byId = new Map(allRows.map((p) => [String(p.id), p]));
            profiles = profileIds.map((id) => byId.get(String(id))).filter(Boolean);
            if (profiles.length === 0) {
                return res.status(400).json({ error: 'No matching profiles for the given selection' });
            }
        }
        const idleProfiles = profiles.filter((p) => !runningProfiles.has(p.id) && !processingProfiles.has(p.id));
        if (idleProfiles.length === 0) {
            return res.status(400).json({
                error:
                    Array.isArray(profileIds) && profileIds.length > 0
                        ? 'No idle profiles in selection (they may already be running)'
                        : 'No idle profiles'
            });
        }

        const mode = runMode === 'sequential' ? 'sequential' : 'parallel';
        executeBatchSession(idleProfiles, mode, !!limitUploads, Number(uploadLimitCount) || 0)
            .catch((err) => console.error('Batch session execution error:', err));

        return res.json({ status: 'started', count: idleProfiles.length, runMode: mode });
    }
});

app.post('/api/open-profile', async (req, res) => {
    const { profileId } = req.body;
    if (!profileId) return res.status(400).json({ error: 'Profile ID is required' });

    const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
    if (!profile) return res.status(404).json({ error: 'Profile not found' });

    if (runningProfiles.has(profileId) || processingProfiles.has(profileId)) {
        return res.status(400).json({ error: 'Profile is currently running automation or processing a video' });
    }

    if (manualBrowsers.has(profileId)) {
        return res.json({ status: 'already_open', message: 'Browser is already open' });
    }

    try {
        const userDataDir = path.join(PROFILES_DIR, profile.name);
        const browserOptions = buildBrowserLaunchOptions(profile, {
            parseProxy,
            log: (msg) => console.log(`[${profile.name}] ${msg}`)
        });

        const browser = await launchProfileBrowser(userDataDir, profile, browserOptions);
        await applyProfileFingerprint(browser, profile);
        await injectProfileCookies(browser, profile);
        manualBrowsers.set(profileId, browser);

        browser.on('close', () => {
            manualBrowsers.delete(profileId);
            console.log(`[${profile.name}] Manual browser closed`);
        });

        const page = await browser.newPage();
        await page.goto('https://www.tiktok.com', { waitUntil: 'domcontentloaded' }).catch(() => null);

        res.json({ status: 'opened', profile: profile.name });
    } catch (error) {
        console.error(`[${profile.name}] Failed to open browser:`, error);
        res.status(500).json({ error: `Failed to open browser: ${error.message}` });
    }
});

async function changeAvatar(profile, avatarImage) {
    const profileId = profile.id;
    const userDataDir = path.join(PROFILES_DIR, profile.name);

    const log = (msg) => {
        const entry = `[${new Date().toISOString()}] [${profile.name}][AVATAR] ${msg}\n`;
        console.log(entry.trim());
        try {
            fs.appendFileSync(path.join(__dirname, 'automation.log'), entry);
        } catch (e) {}
    };

    const browserOptions = buildBrowserLaunchOptions(profile, { parseProxy });

    const browser = await launchProfileBrowser(userDataDir, profile, browserOptions);
    await applyProfileFingerprint(browser, profile);
    await injectProfileCookies(browser, profile);
    avatarChangingProfiles.add(profileId);
    db.prepare("UPDATE profiles SET status = ? WHERE id = ?").run('changing_avatar', profileId);

    log('Avatar change session started');

    try {
        const page = await browser.newPage();

        // Step 1: Navigate to TikTok and find the user's profile URL
        log('Navigating to TikTok...');
        await page.goto('https://www.tiktok.com', { waitUntil: 'networkidle', timeout: 60000 });
        await page.waitForTimeout(3000);

        // Try to get the profile link from the page
        let profileUrl = null;
        try {
            // Look for the profile link in the sidebar/header
            const profileLink = await page.waitForSelector('a[href*="/@"]', { timeout: 10000 });
            const href = await profileLink.getAttribute('href');
            profileUrl = href ? new URL(href, 'https://www.tiktok.com').href : null;
            log(`Found profile link: ${profileUrl}`);
        } catch (e) {
            log(`Could not find profile link: ${e.message}`);
        }

        // If no profile URL found, try clicking profile icon then View profile
        if (!profileUrl) {
            log('Trying profile menu approach...');
            try {
                const profileBtn = await page.waitForSelector('#header-profile-avatar, [data-e2e="profile-icon"]', { timeout: 5000 });
                await profileBtn.click();
                await page.waitForTimeout(2000);
                const viewLink = await page.waitForSelector(':text("View profile")', { timeout: 5000 });
                await viewLink.click();
                await page.waitForTimeout(4000);
                profileUrl = page.url();
                log(`Profile URL from menu: ${profileUrl}`);
            } catch (e) {
                log(`Profile menu approach failed: ${e.message}`);
            }
        }

        // Navigate to profile page if we have a URL and aren't already there
        if (profileUrl && !page.url().includes('/@')) {
            await page.goto(profileUrl, { waitUntil: 'networkidle', timeout: 30000 });
            await page.waitForTimeout(4000);
        }

        log(`On page: ${page.url()}`);

        // Step 2: Click "Edit profile" button
        let editBtn = null;
        try {
            editBtn = await page.waitForSelector(':text("Edit profile")', { timeout: 10000 });
        } catch (e) {
            log(`Edit profile not found: ${e.message}`);
        }

        if (editBtn) {
            await editBtn.click();
            log('Clicked Edit profile');
            await page.waitForTimeout(4000);
        } else {
            const bodyText = await page.evaluate(() => (document.body.innerText || '').substring(0, 500));
            log(`Page text: ${bodyText}`);
            return;
        }

        // Step 3: Wait for the file input to be visible in the modal and upload
        let fileInput = null;
        try {
            fileInput = await page.waitForSelector('input[type="file"]', { timeout: 10000, state: 'visible' });
        } catch (e) {
            log(`File input not found: ${e.message}`);
        }

        if (fileInput) {
            await fileInput.setInputFiles(avatarImage);
            log(`Uploaded avatar: ${avatarImage}`);
            await page.waitForTimeout(4000);

            // Step 4: Click Apply in crop/zoom modal (class ef1kawg9)
            let applyBtn = null;
            try {
                applyBtn = await page.waitForSelector('button.ef1kawg9:has-text("Apply")', { timeout: 15000 });
            } catch (e) {
                log(`Apply button not found: ${e.message}`);
            }
            if (applyBtn) {
                await applyBtn.click({ force: true });
                log('Clicked Apply (crop modal)');
                await page.waitForTimeout(3000);
            } else {
                // Fallback: try generic Apply
                try {
                    const btn = await page.$('button:has-text("Apply")');
                    if (btn) {
                        await btn.click({ force: true });
                        log('Clicked Apply (fallback)');
                        await page.waitForTimeout(3000);
                    }
                } catch (e) {}
            }
        } else {
            return;
        }

        // Step 5: Click Save in edit profile modal
        let saveBtn = null;
        try {
            saveBtn = await page.waitForSelector('button:has-text("Save")', { timeout: 10000 });
        } catch (e) {
            log(`Save button not found: ${e.message}`);
        }

        if (saveBtn) {
            await saveBtn.click({ force: true });
            log('Clicked Save');
            await page.waitForTimeout(4000);
        }

        log('Avatar change flow completed');
    } catch (err) {
        log(`Avatar change error: ${err.message}`);
        throw err;
    } finally {
        avatarChangingProfiles.delete(profileId);
        await browser.close().catch(() => null);
        db.prepare("UPDATE profiles SET status = 'idle' WHERE id = ?").run(profileId);
        log('Avatar change session ended, browser closed.');
    }
}

app.post('/api/change-avatar', async (req, res) => {
    const { profileId, avatarImage } = req.body;
    if (!profileId) return res.status(400).json({ error: 'Profile ID is required' });
    if (!avatarImage) return res.status(400).json({ error: 'No avatar image provided' });

    const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
    if (!profile) return res.status(404).json({ error: 'Profile not found' });

    if (runningProfiles.has(profileId) || processingProfiles.has(profileId)) {
        return res.status(400).json({ error: 'Profile is currently running automation or processing a video' });
    }

    if (avatarChangingProfiles.has(profileId)) {
        return res.status(400).json({ error: 'Profile is already changing avatar' });
    }

    if (!fs.existsSync(avatarImage)) {
        return res.status(400).json({ error: `Avatar image not found: ${avatarImage}` });
    }

    res.json({ status: 'started', profile: profile.name });

    // Run async
    changeAvatar(profile, avatarImage).catch((err) => {
        console.error(`[${profile.name}] Avatar change failed:`, err.message);
    });
});


async function addFavoriteMusic(profile, searchTerm) {
    const profileId = profile.id;
    const userDataDir = path.join(PROFILES_DIR, profile.name);

    const log = (msg) => {
        const entry = `[${new Date().toISOString()}] [${profile.name}][FAV-MUSIC] ${msg}\n`;
        console.log(entry.trim());
        try {
            fs.appendFileSync(path.join(__dirname, 'automation.log'), entry);
        } catch (e) {}
    };

    // Find a dummy video to upload
    let videoPath = null;
    try {
        const dummyFiles = fs.readdirSync(DUMMY_VIDEOS_DIR).filter(f => {
            const ext = path.extname(f).toLowerCase();
            return ['.mp4', '.mov', '.avi', '.mkv', '.webm'].includes(ext);
        });
        if (dummyFiles.length === 0) {
            log('ERROR: No video found in dummy_videos folder. Please add a video file to dummy_videos/');
            return;
        }
        videoPath = path.join(DUMMY_VIDEOS_DIR, dummyFiles[0]);
        log(`Using dummy video: ${dummyFiles[0]}`);
    } catch (e) {
        log(`ERROR reading dummy_videos folder: ${e.message}`);
        return;
    }

    const browserOptions = buildBrowserLaunchOptions(profile, { parseProxy });

    const browser = await launchProfileBrowser(userDataDir, profile, browserOptions);
    await applyProfileFingerprint(browser, profile);
    await injectProfileCookies(browser, profile);
    addingFavoriteMusicProfiles.add(profileId);
    db.prepare("UPDATE profiles SET status = ? WHERE id = ?").run('adding_favorite_music', profileId);

    log(`Searching for music: "${searchTerm}"`);

    try {
        const page = await browser.newPage();

        // Step 1: Navigate to upload page
        log('Navigating to upload page...');
        let initialized = false;
        for (let attempt = 1; attempt <= 3; attempt++) {
            try {
                await page.goto('https://www.tiktok.com/tiktokstudio/upload', {
                    waitUntil: 'domcontentloaded',
                    timeout: 30000
                });

                for (let poll = 0; poll < 30; poll++) {
                    const hasInput = await page.locator('input[type="file"]').count().then(c => c > 0).catch(() => false);
                    const hasButton = await page.locator('button.upload-stage-btn, .upload-stage-btn, [data-e2e="upload-video-button"]').count().then(c => c > 0).catch(() => false);

                    if (hasButton || hasInput) {
                        log('Upload page components detected.');
                        initialized = true;
                        break;
                    }
                    await page.waitForTimeout(1000);
                }
                if (initialized) break;
            } catch (e) {
                log(`Attempt ${attempt} failed: ${e.message}`);
            }
        }

        if (!initialized) {
            log('ERROR: Upload page components not found.');
            return;
        }

        // Step 2: Upload the dummy video
        log('Uploading dummy video...');
        let uploaded = false;

        // Strategy 1: Intercept filechooser via upload button
        const uploadButtonSelectors = [
            '[data-e2e="upload-video-button"]',
            'button.upload-stage-btn',
            'button:has-text("Select videos")',
            '.upload-stage-btn',
            'button[class*="upload"]'
        ];
        for (const sel of uploadButtonSelectors) {
            try {
                const el = await page.waitForSelector(sel, { timeout: 200, state: 'visible' }).catch(() => null);
                if (el) {
                    log(`Found upload button: ${sel}. Intercepting filechooser...`);
                    const [fileChooser] = await Promise.all([
                        page.waitForEvent('filechooser', { timeout: 20000 }),
                        el.click()
                    ]);
                    await fileChooser.setFiles(videoPath);
                    log('Video file selected via upload button.');
                    uploaded = true;
                    break;
                }
            } catch (e) {}
        }

        // Strategy 2: Unhide file input and setInputFiles
        if (!uploaded) {
            log('Strategy 2: unhide input and setInputFiles...');
            try {
                await page.evaluate(() => {
                    const input = document.querySelector('input[type="file"]');
                    if (input) {
                        input.style.display = 'block';
                        input.style.visibility = 'visible';
                        input.style.opacity = '1';
                        input.style.position = 'fixed';
                        input.style.top = '0';
                        input.style.left = '0';
                        input.style.zIndex = '99999';
                    }
                });
                await page.waitForTimeout(500);
                const [fileChooser] = await Promise.all([
                    page.waitForEvent('filechooser', { timeout: 5000 }),
                    page.click('input[type="file"]')
                ]);
                await fileChooser.setFiles(videoPath);
                log('Video file selected via Strategy 2.');
                uploaded = true;
            } catch (e) {}
        }

        if (!uploaded) {
            log('ERROR: Could not upload dummy video.');
            return;
        }

        // Step 3: Wait for upload UI to appear, then wait for processing to complete
        // TikTok now requires video processing to finish before the edit sound button is enabled
        log('Waiting for upload UI components...');
        try {
            await page.waitForSelector('button[data-button-name="sounds"], button:has-text("Post"), button:has-text("Cancel")', { timeout: 120000 });
            log('Upload UI detected. Waiting for video processing to complete...');
        } catch (e) {
            log(`Upload UI did not appear: ${e.message}`);
        }

        // Wait for upload to complete (Cancel button detaches)
        try {
            const cancelBtn = page.locator('button:has-text("Cancel")');
            await cancelBtn.waitFor({ state: 'detached', timeout: 20 * 60 * 1000 });
            log('Upload complete (Cancel button gone). Waiting for processing...');
            await page.waitForTimeout(3000);
        } catch (e) {
            log(`Wait for upload completion timed out or failed: ${e.message}`);
        }

        // Step 4: Wait for sounds button to be enabled (processing complete) then click
        log('Waiting for Sounds button to become enabled (processing complete)...');
        let soundsBtn = null;
        try {
            soundsBtn = await page.waitForSelector(
                'button[data-button-name="sounds"]:not([disabled])',
                { timeout: 300000, state: 'visible' }
            );
            log('Video processing complete — sounds button is now enabled.');
        } catch (e) {
            log(`Sounds button did not become enabled directly: ${e.message}`);
            // Try clicking Edit video first to reveal the sounds button
            try {
                const editBtn = await page.$('button:has-text("Edit video"), button:has-text("Edit")');
                if (editBtn && await editBtn.isVisible()) {
                    log('Clicking Edit Video first...');
                    await editBtn.click();
                    await page.waitForTimeout(3000);
                    soundsBtn = await page.waitForSelector(
                        'button[data-button-name="sounds"]:not([disabled])',
                        { timeout: 60000, state: 'visible' }
                    ).catch(() => null);
                }
            } catch (e2) {
                log(`Edit video approach failed: ${e2.message}`);
            }
        }

        if (!soundsBtn) {
            log('ERROR: Sounds button not found or still disabled after processing wait');
            await page.screenshot({ path: path.join(__dirname, `debug_${profile.name}_no_sounds.png`) }).catch(() => null);
            return;
        }

        log('Clicking enabled Sounds button...');
        await soundsBtn.click();

        // Step 5: Wait for search input to appear in Sounds panel (no hardcoded wait)
        log('Waiting for search input to appear in Sounds panel...');
        await page.screenshot({ path: path.join(__dirname, `debug_${profile.name}_sounds_panel.png`) }).catch(() => null);

        const searchInputSelectors = [
            'input[placeholder="Search sounds"]',
            'input[placeholder*="sound" i]',
            'input[placeholder*="music" i]',
        ];

        let searchInput = null;
        for (let i = 0; i < 30; i++) {
            for (const sel of searchInputSelectors) {
                try {
                    const el = await page.$(sel);
                    if (el && await el.isVisible()) {
                        searchInput = el;
                        log(`Found search input via: ${sel}`);
                        break;
                    }
                } catch (err) {}
            }
            if (searchInput) break;
            await page.waitForTimeout(1000);
        }

        if (!searchInput) {
            log('ERROR: Search input not found in Sounds panel');
            await page.screenshot({ path: path.join(__dirname, `debug_${profile.name}_no_search.png`) }).catch(() => null);
            return;
        }

        log('Sounds panel ready. Waiting 4 seconds for UI stability before typing...');
        await page.waitForTimeout(4000);

        const musicTerms = (searchTerm || '').split(',').map(s => s.trim()).filter(Boolean);
        if (musicTerms.length === 0) {
            log('WARNING: Search term is empty.');
            return;
        }

        log(`Favorite music flow starting for ${musicTerms.length} song(s)...`);
        await page.waitForTimeout(2000);

        for (let termIdx = 0; termIdx < musicTerms.length; termIdx++) {
            const currentTerm = musicTerms[termIdx];
            log(`[${termIdx + 1}/${musicTerms.length}] Processing favorite music for term: "${currentTerm}"`);

            if (termIdx > 0) {
                // Clear previous search term
                const clearBtn = await page.$('[data-icon="x-circle-fill"], svg[data-icon="x-circle-fill"]');
                if (clearBtn) {
                    await clearBtn.click();
                } else {
                    await searchInput.focus();
                    await searchInput.click({ clickCount: 3 });
                    await page.keyboard.press('Control+A');
                    await page.keyboard.press('Backspace');
                }
                await page.waitForTimeout(1000);
            }

            // Fill search term and trigger search
            log(`Setting search term: "${currentTerm}"`);
            await searchInput.focus();
            await searchInput.click();
            await page.keyboard.type(currentTerm, { delay: 30 });
            await page.waitForTimeout(1500);

            await page.keyboard.press('Enter');
            log(`Enter pressed for "${currentTerm}", waiting for search results...`);
            await page.waitForTimeout(1000);

            try {
                await page.waitForSelector('div[role="listitem"][data-item-id]', { timeout: 20000 });
                log(`Search results refreshed for "${currentTerm}".`);
            } catch (e) {
                log(`Wait for search results timed out for "${currentTerm}". Proceeding anyway...`);
            }
            await page.waitForTimeout(1500);

            // Click star/bookmark on first search result
            const firstItem = await page.$('div[role="listitem"][data-item-id]');
            if (!firstItem) {
                log(`WARNING: No search results found for "${currentTerm}"`);
                await page.screenshot({ path: path.join(__dirname, `debug_${profile.name}_no_results_${termIdx}.png`) }).catch(() => null);
                continue;
            }

            log(`Hovering first result for "${currentTerm}"...`);
            await firstItem.hover();
            await page.waitForTimeout(1200);

            const starClicked = await page.evaluate(() => {
                const item = document.querySelector('div[role="listitem"][data-item-id]');
                if (!item) return 'no_item';

                const opDiv = item.querySelector('[class*="operation"]');
                if (!opDiv) return 'no_operation';

                const buttons = opDiv.querySelectorAll('button');
                for (const btn of buttons) {
                    if (btn.querySelector('[data-icon="plus-bold"]')) continue;
                    btn.click();
                    return 'clicked';
                }

                const icons = opDiv.querySelectorAll('[data-icon]');
                for (const icon of icons) {
                    const name = icon.getAttribute('data-icon') || '';
                    if (name && name !== 'plus-bold' && name !== 'Loading' && name !== 'center') {
                        const btn = icon.closest('button');
                        if (btn) { btn.click(); return 'clicked_icon_' + name; }
                    }
                }

                return 'no_star_btn';
            });

            log(`Star click result for "${currentTerm}": ${starClicked}`);

            if (starClicked.startsWith('clicked')) {
                log(`Clicked star/bookmark on first result — music "${currentTerm}" favorited`);
            } else {
                log(`WARNING: Could not click star for "${currentTerm}" — ${starClicked}`);
            }

            await page.waitForTimeout(1500);
        }

        log('Favorite music flow completed for all terms');
    } catch (err) {
        log(`Favorite music error: ${err.message}`);
        throw err;
    } finally {
        addingFavoriteMusicProfiles.delete(profileId);
        await browser.close().catch(() => null);
        db.prepare("UPDATE profiles SET status = 'idle' WHERE id = ?").run(profileId);
        log('Favorite music session ended, browser closed.');
    }
}

app.post('/api/add-favorite-music', async (req, res) => {
    const { profileId, searchTerm } = req.body;
    if (!profileId) return res.status(400).json({ error: 'Profile ID is required' });
    if (!searchTerm || !searchTerm.trim()) return res.status(400).json({ error: 'Search term is required' });

    const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
    if (!profile) return res.status(404).json({ error: 'Profile not found' });

    if (runningProfiles.has(profileId) || processingProfiles.has(profileId)) {
        return res.status(400).json({ error: 'Profile is currently running automation or processing a video' });
    }

    if (avatarChangingProfiles.has(profileId)) {
        return res.status(400).json({ error: 'Profile is currently changing avatar' });
    }

    if (addingFavoriteMusicProfiles.has(profileId)) {
        return res.status(400).json({ error: 'Profile is already adding favorite music' });
    }

    res.json({ status: 'started', profile: profile.name });

    // Run async — fire and forget
    addFavoriteMusic(profile, searchTerm.trim()).catch((err) => {
        console.error(`[${profile.name}] Add favorite music failed:`, err.message);
    });
});


async function executeBatchSession(idleProfiles, runMode, limitUploads = false, uploadLimitCount = 0) {
    const session = {
        id: Date.now(),
        totalProfiles: idleProfiles.length,
        runMode,
        limitUploads: !!limitUploads,
        uploadLimitCount: Number(uploadLimitCount) || 0,
        round: 1,
        status: 'running_round1', // 'running_round1' | 'retrying_round2' | 'completed'
        round1: {
            total: idleProfiles.length,
            completed: [],
            failed: []
        },
        retry: {
            total: 0,
            completed: [],
            failed: []
        },
        summary: null,
        message: `Đang chạy Lượt 1 cho ${idleProfiles.length} profile (${runMode === 'sequential' ? 'tuần tự' : 'cùng lúc'})`
    };
    currentBatchSession = session;

    console.log(`[BatchSession] Starting Round 1 with ${idleProfiles.length} profiles...`);

    const runBatchQueue = async (profilesToRun, onProfileDone) => {
        if (runMode === 'sequential') {
            for (const profile of profilesToRun) {
                if (runningProfiles.has(profile.id)) continue;
                const res = await runSingleProfile(profile, session.limitUploads, session.uploadLimitCount);
                onProfileDone(profile, res);
            }
        } else {
            const maxConcurrency = Number(getConfig('maxConcurrency', 2));
            const queue = [...profilesToRun];
            const active = [];

            async function processQueue() {
                while (queue.length > 0) {
                    if (active.length >= maxConcurrency) {
                        await Promise.race(active);
                        continue;
                    }
                    const profile = queue.shift();
                    const promise = runSingleProfile(profile, session.limitUploads, session.uploadLimitCount)
                        .then((res) => {
                            onProfileDone(profile, res);
                        })
                        .finally(() => {
                            const idx = active.indexOf(promise);
                            if (idx !== -1) active.splice(idx, 1);
                        });
                    active.push(promise);
                }
                await Promise.all(active);
            }
            await processQueue();
        }
    };

    // --- Round 1 Execution ---
    await runBatchQueue(idleProfiles, (profile, res) => {
        if (res && res.success) {
            session.round1.completed.push({ id: profile.id, name: profile.name, uploadedCount: res.uploadedCount });
            console.log(`[BatchSession] Round 1: ${profile.name} completed (${res.uploadedCount} uploaded).`);
        } else {
            const errReason = res?.error || 'No videos uploaded / error';
            session.round1.failed.push({ id: profile.id, name: profile.name, error: errReason });
            console.log(`[BatchSession] Round 1: ${profile.name} failed (${errReason}).`);
        }
        session.message = `Lượt 1: ${session.round1.completed.length}/${session.round1.total} hoàn thành, ${session.round1.failed.length} lỗi`;
    });

    console.log(`[BatchSession] Round 1 completed. ${session.round1.completed.length} succeeded, ${session.round1.failed.length} failed.`);

    // --- Round 2 Execution (Auto-Retry for failed profiles) ---
    if (session.round1.failed.length > 0) {
        const failedIds = new Set(session.round1.failed.map((p) => p.id));
        const profilesToRetry = idleProfiles.filter((p) => failedIds.has(p.id));

        if (profilesToRetry.length > 0) {
            session.status = 'retrying_round2';
            session.round = 2;
            session.retry.total = profilesToRetry.length;
            session.message = `Lượt 1 hoàn thành (${session.round1.completed.length} thành công, ${session.round1.failed.length} lỗi). Đang chạy lại ${profilesToRetry.length} profile lỗi...`;

            console.log(`[BatchSession] Starting Retry Round for ${profilesToRetry.length} failed profiles (maxConcurrency=${getConfig('maxConcurrency', 2)})...`);

            sendTelegramNotification(`⚠️ <b>Batch Upload - Lượt 1 Hoàn Tất</b>\n- Thành công: ${session.round1.completed.length}\n- Lỗi: ${session.round1.failed.length}\n\n🔄 <i>Tự động chạy lại ${profilesToRetry.length} profile bị lỗi...</i>`).catch(() => null);

            await runBatchQueue(profilesToRetry, (profile, res) => {
                if (res && res.success) {
                    session.retry.completed.push({ id: profile.id, name: profile.name, uploadedCount: res.uploadedCount });
                    console.log(`[BatchSession] Retry: ${profile.name} succeeded on retry (${res.uploadedCount} uploaded).`);
                } else {
                    const errReason = res?.error || 'Failed on retry';
                    session.retry.failed.push({ id: profile.id, name: profile.name, error: errReason });
                    console.log(`[BatchSession] Retry: ${profile.name} failed again (${errReason}).`);
                }
                session.message = `Đang chạy lại: ${session.retry.completed.length + session.retry.failed.length}/${session.retry.total} (${session.retry.completed.length} thành công, ${session.retry.failed.length} vẫn lỗi)`;
            });
        }
    }

    // --- Finalization ---
    session.status = 'completed';
    const totalSucceeded = session.round1.completed.length + session.retry.completed.length;
    const finalFailed = session.retry.total > 0 ? session.retry.failed : session.round1.failed;

    let finalSummaryText = '';
    if (session.round1.failed.length === 0) {
        finalSummaryText = `🎉 Tất cả ${session.totalProfiles} profile đã hoàn thành xuất sắc trong lượt 1!`;
    } else {
        finalSummaryText = `📊 Hoàn tất batch upload!\n• Lượt 1: ${session.round1.completed.length}/${session.totalProfiles} thành công, ${session.round1.failed.length} lỗi.\n• Lượt retry: ${session.retry.completed.length}/${session.retry.total} thành công.\n• Tổng kết: ${totalSucceeded}/${session.totalProfiles} thành công, ${finalFailed.length} lỗi.`;
    }

    session.summary = {
        totalProfiles: session.totalProfiles,
        round1Completed: session.round1.completed,
        round1Failed: session.round1.failed,
        retryCompleted: session.retry.completed,
        retryFailed: session.retry.failed,
        totalSucceeded,
        finalFailed,
        finalSummaryText
    };
    session.message = finalSummaryText;

    console.log(`[BatchSession] Execution finished:\n${finalSummaryText}`);
    sendTelegramNotification(finalSummaryText.replace(/\n/g, '<br/>')).catch(() => null);
}

async function runAllParallel(profilesToRun, limitUploads = false, uploadLimitCount = 0) {
    return executeBatchSession(profilesToRun, 'parallel', limitUploads, uploadLimitCount);
}

async function runAllSequential(profilesToRun, limitUploads = false, uploadLimitCount = 0) {
    return executeBatchSession(profilesToRun, 'sequential', limitUploads, uploadLimitCount);
}

const describeScheduleInput = (input) => {
    const hint = getScheduleHintText(input) || 'no-hint';
    return `#${input.index} kind=${inferScheduleFieldKind(input)} hint="${hint.slice(0, 80)}"`;
};

// New TikTok Studio schedule UI (some profiles): date/time are Picker comboboxes, not text inputs.
const SCHEDULE_PICKER_TRIGGER = '.scheduled-picker .Picker__trigger';

// Legacy TikTok Studio schedule UI: readonly text inputs backed by a custom
// calendar + a two-column time dropdown. Selectors verified against the live DOM.
const CALENDAR_WRAPPER = '.calendar-wrapper';
const TIME_PICKER_CONTAINER = '.tiktok-timepicker-time-picker-container';
const TIME_PICKER_COLUMN = '.tiktok-timepicker-time-scroll-container';
const TIME_PICKER_OPTION = '.tiktok-timepicker-option-item';

async function resolveSchedulePickers(page, log) {
    const triggers = page.locator(`${SCHEDULE_PICKER_TRIGGER}:visible`);
    const count = await triggers.count();
    if (count < 2) return null;

    const metas = [];
    for (let index = 0; index < count; index++) {
        const meta = await triggers.nth(index).evaluate((el) => ({
            placeholder: '',
            ariaLabel: el.getAttribute('aria-label') || '',
            label: '',
            name: '',
            id: '',
            value: (el.querySelector('.Picker__value')?.textContent || '').trim()
        }));
        metas.push({ index, mode: 'picker', ...meta });
    }

    const date = metas.find((m) => /date/i.test(m.ariaLabel)) || metas[0];
    const time = metas.find((m) => /time/i.test(m.ariaLabel)) || metas.find((m) => m.index !== date.index);
    log(`Schedule Picker UI detected: date="${date.value}" time="${time?.value}"`);
    return { date, time };
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

async function fillSchedulePicker(page, pickerMeta, value, label, log) {
    const trigger = page.locator(`${SCHEDULE_PICKER_TRIGGER}:visible`).nth(pickerMeta.index);
    log(`Setting ${label} via Picker UI (${pickerMeta.ariaLabel || '#' + pickerMeta.index}) => ${value}`);

    await trigger.scrollIntoViewIfNeeded().catch(() => null);
    if ((await trigger.getAttribute('aria-expanded')) !== 'true') {
        await trigger.click();
    }
    await page.waitForTimeout(800);

    if (label === 'Date') {
        const { year, month, day } = parseScheduleDateValue(value);
        if (!isValidScheduleDateParts({ year, month, day })) {
            throw new Error(`Cannot parse target date "${value}"`);
        }
        const panel = page.locator('[role="dialog"] .DatePicker__panel:visible').first();
        await panel.waitFor({ state: 'visible', timeout: 5000 });

        // Navigate to target month/year
        for (let step = 0; step < 24; step++) {
            const titleMonth = (await panel.locator('.DatePicker__titleMonth').textContent().catch(() => '') || '').trim();
            const titleYear = Number((await panel.locator('.DatePicker__titleYear').textContent().catch(() => '') || '').trim());
            const shownMonth = MONTH_NAMES.findIndex((m) => m.toLowerCase().startsWith(titleMonth.toLowerCase().slice(0, 3))) + 1;
            if (!shownMonth || !titleYear) break;
            const diff = (year - titleYear) * 12 + (month - shownMonth);
            if (diff === 0) break;
            await panel.locator(diff > 0 ? 'button[aria-label="Next month"]' : 'button[aria-label="Previous month"]').click();
            await page.waitForTimeout(400);
        }

        const dayEl = panel.locator('button.DatePicker__day[data-outside="false"]')
            .filter({ hasText: new RegExp(`^${day}$`) }).first();
        if (await dayEl.getAttribute('data-disabled') === 'true') {
            log(`Warning: day ${day} is disabled in Picker calendar.`);
        }
        await dayEl.click();
        log(`Clicked day ${day} (${MONTH_NAMES[month - 1]} ${year}) in Picker calendar.`);
    } else {
        const [hourStr, rest = ''] = value.split(':');
        let hour = Number(hourStr);
        const minute = Number(rest.slice(0, 2));
        const meridiem = /pm/i.test(rest) ? 'PM' : /am/i.test(rest) ? 'AM' : null;
        if (meridiem === 'PM' && hour < 12) hour += 12;
        if (meridiem === 'AM' && hour === 12) hour = 0;

        const panel = page.locator('[role="dialog"] .TimePicker__panel:visible').first();
        await panel.waitFor({ state: 'visible', timeout: 5000 });
        const hoursCol = panel.locator('[role="listbox"][aria-label="Hours"]');
        const minutesCol = panel.locator('[role="listbox"][aria-label="Minutes"]');
        const is12h = (await hoursCol.locator('button[aria-label="Hours 13"]').count()) === 0;

        const hourLabel = is12h ? String(hour % 12 || 12).padStart(2, '0') : String(hour).padStart(2, '0');
        let hourEl = hoursCol.locator(`button[aria-label="Hours ${hourLabel}"]`);
        if (!(await hourEl.count())) hourEl = hoursCol.locator(`button[aria-label="Hours ${Number(hourLabel)}"]`);
        await hourEl.first().scrollIntoViewIfNeeded().catch(() => null);
        await hourEl.first().click();
        await page.waitForTimeout(400);

        // Minutes list is in 5-min steps; pick exact match, otherwise nearest available
        const minuteOptions = await minutesCol.locator('button[role="option"]').evaluateAll((els) =>
            els.map((el) => ({ label: el.getAttribute('aria-label'), num: Number(el.textContent.trim()) })));
        let target = minuteOptions.find((o) => o.num === minute);
        if (!target && minuteOptions.length) {
            target = minuteOptions.reduce((best, o) => (Math.abs(o.num - minute) < Math.abs(best.num - minute) ? o : best));
            log(`Warning: minute ${minute} not available in Picker, using nearest ${target.num}.`);
        }
        if (target) {
            const minuteEl = minutesCol.locator(`button[aria-label="${target.label}"]`).first();
            await minuteEl.scrollIntoViewIfNeeded().catch(() => null);
            await minuteEl.click();
            await page.waitForTimeout(400);
        }

        if (is12h) {
            const ampmEl = panel.locator('[role="listbox"]').nth(2)
                .locator('button[role="option"]').filter({ hasText: hour >= 12 ? /PM/i : /AM/i }).first();
            if (await ampmEl.count()) await ampmEl.click();
        }
    }

    await page.waitForTimeout(800);
    if ((await trigger.getAttribute('aria-expanded')) === 'true') {
        await page.keyboard.press('Escape').catch(() => null);
        await page.waitForTimeout(500);
    }

    const shown = (await trigger.locator('.Picker__value').textContent().catch(() => '') || '').trim();
    log(`${label} Picker value after select: ${shown || '<empty>'}`);
}

async function resolveScheduleInputs(page, log) {
    await page.waitForFunction((pickerSelector) => {
        const isVisible = (el) => {
            const style = window.getComputedStyle(el);
            const rect = el.getBoundingClientRect();
            return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        };
        const visibleInputs = Array.from(document.querySelectorAll('input.TUXTextInputCore-input')).filter(isVisible);
        const visiblePickers = Array.from(document.querySelectorAll(pickerSelector)).filter(isVisible);

        return visibleInputs.length >= 2 || visiblePickers.length >= 2;
    }, SCHEDULE_PICKER_TRIGGER, { timeout: 10000 }).catch(() => null);

    const pickers = await resolveSchedulePickers(page, log);
    if (pickers) return pickers;

    const locator = page.locator('input.TUXTextInputCore-input:visible');
    const count = await locator.count();
    const inputs = [];

    for (let index = 0; index < count; index++) {
        const meta = await locator.nth(index).evaluate((input) => {
            const rect = input.getBoundingClientRect();
            return {
                placeholder: input.getAttribute('placeholder') || '',
                ariaLabel: input.getAttribute('aria-label') || '',
                label: (input.closest('label')?.innerText || input.parentElement?.innerText || '').trim().slice(0, 120),
                name: input.getAttribute('name') || '',
                id: input.id || '',
                value: input.value || '',
                top: rect.top,
                left: rect.left
            };
        });

        inputs.push({ index, ...meta });
    }

    const orderedInputs = sortScheduleInputs(inputs);
    if (orderedInputs.length === 0) {
        throw new Error('No visible schedule inputs found');
    }

    log(`Visible schedule inputs: ${orderedInputs.map(describeScheduleInput).join(' | ')}`);

    const selected = { date: null, time: null };
    for (const input of orderedInputs) {
        const kind = inferScheduleFieldKind(input);
        if (kind === 'date' && !selected.date) selected.date = input;
        if (kind === 'time' && !selected.time) selected.time = input;
    }

    if (!selected.date) {
        selected.date = orderedInputs[0];
    }

    if (!selected.time) {
        selected.time = orderedInputs.find((input) => input.index !== selected.date?.index) || orderedInputs[1] || null;
    }

    return selected;
}

// Dismiss an open schedule dropdown. Escape alone does not always close TikTok's
// calendar/time popups; a click on neutral page chrome does. Left open, the popup
// overlays the form and can intercept the Post click further down the flow.
async function closeSchedulePopup(page, popupSelector, log) {
    const popup = page.locator(popupSelector).first();
    const isOpen = () => popup.isVisible({ timeout: 500 }).catch(() => false);

    // Always send Escape, even when `popupSelector` reports nothing visible: a UI
    // variant may render the dropdown under a class we do not match, and an unseen
    // overlay still swallows the Post click. Escape on a closed popup is harmless.
    await page.keyboard.press('Escape').catch(() => null);
    await page.waitForTimeout(400);
    if (!(await isOpen())) return true;

    await page.mouse.click(5, 5).catch(() => null);
    await page.waitForTimeout(500);
    const stillOpen = await isOpen();
    if (stillOpen && typeof log === 'function') {
        log(`Warning: schedule popup ${popupSelector} stayed open after Escape + click-away.`);
    }
    return !stillOpen;
}

async function fillScheduleInput(page, inputMeta, value, label, log) {
    if (!inputMeta) {
        throw new Error(`${label} input not found`);
    }

    if (inputMeta.mode === 'picker') {
        return fillSchedulePicker(page, inputMeta, value, label, log);
    }

    const input = page.locator('input.TUXTextInputCore-input:visible').nth(inputMeta.index);
    log(`Setting ${label} using ${describeScheduleInput(inputMeta)} => ${value}`);

    await input.scrollIntoViewIfNeeded();

    // Bypassing 'readonly' attribute to allow filling
    await input.evaluate(el => el.removeAttribute('readonly')).catch(() => null);

    await input.click({ clickCount: 3 });
    await page.waitForTimeout(500);

    // Special handling for the TikTok Time Picker.
    //
    // The real DOM is two scrolling columns, NOT the `.tiktok-timepicker-left` /
    // `-right` classes this used to look for (those match nothing, so no option was
    // ever clicked and the code fell through to a raw value fill that React discards):
    //
    //   .tiktok-timepicker-time-picker-container
    //     .tiktok-timepicker-picker-decoration            ":"
    //     .tiktok-timepicker-time-scroll-container  [0]   hours   00..23
    //       .tiktok-timepicker-option-list > .tiktok-timepicker-option-item
    //     .tiktok-timepicker-time-scroll-container  [1]   minutes 00,05,..,55
    if (label === 'Time') {
        const picker = page.locator(TIME_PICKER_CONTAINER).first();

        // The picker occasionally fails to open (e.g. the date calendar from the
        // previous step is still closing). Retry opening it. Never fall through to a
        // raw text fill for the time: TikTok's React state ignores it, the input
        // merely *displays* the typed value, and the video silently keeps the
        // default time (observed: "01:40" shown, "Nov 4, 10:10 PM" scheduled).
        let pickerOpen = await picker.isVisible({ timeout: 2000 }).catch(() => false);
        for (let reopen = 1; !pickerOpen && reopen <= 3; reopen++) {
            log(`Time picker not visible; closing popups and reopening (${reopen}/3)...`);
            await closeSchedulePopup(page, CALENDAR_WRAPPER, log);
            await input.click({ timeout: 5000 }).catch(() => null);
            await page.waitForTimeout(1000);
            pickerOpen = await picker.isVisible({ timeout: 2000 }).catch(() => false);
        }
        if (!pickerOpen) {
            throw new Error('Time picker did not open after retries; refusing raw fill (TikTok ignores it).');
        }

        try {
            {
                log(`Time picker detected. Selecting items directly...`);

                const [hourRaw, minuteRaw = ''] = value.split(':');
                let hour = Number(hourRaw);
                const minute = Number(minuteRaw.slice(0, 2));
                if (/pm/i.test(value) && hour < 12) hour += 12;
                if (/am/i.test(value) && hour === 12) hour = 0;

                const columns = picker.locator(TIME_PICKER_COLUMN);
                const hourCol = columns.nth(0);
                const minuteCol = columns.nth(1);

                const clickOption = async (column, text, what) => {
                    const option = column.locator(TIME_PICKER_OPTION)
                        .filter({ hasText: new RegExp(`^${text}$`) }).first();
                    if (!(await option.count())) {
                        throw new Error(`${what} option "${text}" not present in picker`);
                    }
                    await option.scrollIntoViewIfNeeded().catch(() => null);
                    await option.click({ force: true });
                    await page.waitForTimeout(400);
                };

                await clickOption(hourCol, String(hour).padStart(2, '0'), 'Hour');

                // The minutes column only offers 5-minute steps; snap to the nearest.
                const minuteOptions = await minuteCol.locator(TIME_PICKER_OPTION)
                    .evaluateAll((els) => els.map((el) => Number(el.textContent.trim()))
                        .filter((n) => Number.isFinite(n)));
                let targetMinute = minute;
                if (minuteOptions.length && !minuteOptions.includes(minute)) {
                    targetMinute = minuteOptions.reduce((best, o) =>
                        (Math.abs(o - minute) < Math.abs(best - minute) ? o : best), minuteOptions[0]);
                    log(`Warning: minute ${minute} unavailable, snapping to ${targetMinute}.`);
                }
                await clickOption(minuteCol, String(targetMinute).padStart(2, '0'), 'Minute');

                // Close the dropdown before returning: if it stays open it overlays
                // the form and can swallow the later Post click. Never close it by
                // clicking the input again -- that click lands on the overlay and
                // Playwright's actionability check blocks for the full 30s timeout.
                await closeSchedulePopup(page, TIME_PICKER_CONTAINER, log);

                const picked = await input.inputValue().catch(() => '');
                log(`Time picker selection result: "${picked}"`);
                // Compare the meaning, not the text: the field may render 12-hour
                // ("12:00 AM") while we asked for "00:00".
                if (displayedTimeMatches(picked, { hour, minute: targetMinute })) return;
                throw new Error(`Time picker value "${picked}" != expected ${hour}:${targetMinute}`);
            }
        } catch (e) {
            log(`Time picker interaction failed: ${e.message}.`);
            await closeSchedulePopup(page, TIME_PICKER_CONTAINER, log);
            throw e;
        }
    }

    // Special handling for the TikTok Date Picker.
    //
    // The grid always renders whole weeks, so the first and last rows carry days
    // from the neighbouring months. Those share `class="day"` with real days, which
    // made the old text-match ambiguous: rolling 23:50 Oct 31 -> 00:00 Nov 1 looked
    // for "1" while October was still displayed and would have hit *Oct 1*. The
    // calendar also never advanced a month, so a cross-month roll could not work at
    // all. Navigate by the header first, then address the day by grid index.
    if (label === 'Date') {
        try {
            // Click input once to open calendar if not already open
            if (!(await page.locator(CALENDAR_WRAPPER).isVisible({ timeout: 500 }).catch(() => false))) {
                await input.click();
            }
            await page.waitForTimeout(1000);

            const picker = page.locator(CALENDAR_WRAPPER).first();
            if (await picker.isVisible({ timeout: 3000 })) {
                log(`Calendar picker detected. Selecting day directly...`);

                const { year, month, day } = parseScheduleDateValue(value);

                // Never walk the calendar on an unparsable target. A NaN month makes
                // every comparison below false, so `diff > 0` stays false and the loop
                // clicks "previous month" until it hits its own cap -- observed as the
                // calendar sitting on November 2024, 24 clicks behind.
                if (!isValidScheduleDateParts({ year, month, day })) {
                    throw new Error(`Cannot parse target date "${value}"`);
                }
                log(`Target date: ${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`);

                // Identify the month arrows by their on-screen position rather than
                // by DOM order: leftmost is "previous", rightmost is "next". Index
                // order is not reliable across the two Studio UI variants.
                const arrows = picker.locator('.arrow');
                const arrowBoxes = await arrows.evaluateAll((els) =>
                    els.map((el, i) => ({ i, x: el.getBoundingClientRect().left })));
                arrowBoxes.sort((a, b) => a.x - b.x);
                const prevArrow = arrowBoxes.length ? arrows.nth(arrowBoxes[0].i) : null;
                const nextArrow = arrowBoxes.length ? arrows.nth(arrowBoxes[arrowBoxes.length - 1].i) : null;
                log(`Calendar arrows: ${arrowBoxes.length} found (prev=#${arrowBoxes[0]?.i}, next=#${arrowBoxes[arrowBoxes.length - 1]?.i}).`);

                const readHeader = async () => {
                    const name = ((await picker.locator('.month-title').textContent().catch(() => '')) || '').trim();
                    const yr = Number(((await picker.locator('.year-title').textContent().catch(() => '')) || '').trim());
                    return {
                        name,
                        year: yr,
                        month: MONTH_NAMES.findIndex((m) => m.toLowerCase().startsWith(name.toLowerCase().slice(0, 3))) + 1,
                        text: `${name} ${yr}`
                    };
                };

                // Walk to the target month. Bail the moment a click fails to change the
                // header, instead of hammering the same arrow up to the iteration cap.
                let navigated = false;
                let lastHeaderText = null;
                for (let step = 0; step < 24; step++) {
                    const shown = await readHeader();
                    if (!shown.month || !shown.year) {
                        log(`Could not read calendar header (month="${shown.name}" year="${shown.year}").`);
                        break;
                    }
                    const diff = (year - shown.year) * 12 + (month - shown.month);
                    if (diff === 0) { navigated = true; break; }
                    if (shown.text === lastHeaderText) {
                        log(`Calendar stuck on ${shown.text} -- month arrow did not respond. Aborting navigation.`);
                        break;
                    }
                    lastHeaderText = shown.text;
                    const arrow = diff > 0 ? nextArrow : prevArrow;
                    if (!arrow) {
                        log(`No month arrows found in calendar; cannot navigate.`);
                        break;
                    }
                    log(`Calendar shows ${shown.text}; moving ${diff > 0 ? 'forward' : 'back'} one month.`);
                    await arrow.click({ force: true });
                    await page.waitForTimeout(600);
                }

                if (navigated) {
                    // Day 1 of the displayed month is the first cell reading "1":
                    // leading cells belong to the previous month and count upward to
                    // its last day, so they can never be "1".
                    const cells = await picker.locator('.day-span-container span.day')
                        .evaluateAll((els) => els.map((el) => ({
                            text: el.textContent.trim(),
                            cls: typeof el.className === 'string' ? el.className : ''
                        })));
                    const firstOfMonth = cells.findIndex((c) => c.text === '1');
                    const targetIndex = firstOfMonth + (day - 1);

                    if (firstOfMonth === -1 || targetIndex >= cells.length || cells[targetIndex].text !== String(day)) {
                        log(`Could not locate day ${day} in the ${MONTH_NAMES[month - 1]} ${year} grid.`);
                    } else {
                        if (!/\bvalid\b/.test(cells[targetIndex].cls)) {
                            log(`Warning: day ${day} is not marked valid (likely in the past).`);
                        }
                        await picker.locator('.day-span-container span.day').nth(targetIndex).click({ force: true });
                        await page.waitForTimeout(1000);

                        const picked = await input.inputValue().catch(() => '');
                        log(`Date picker selection result: "${picked}"`);
                        // Compare the meaning, not the text: the older UI renders
                        // "Nov 1, 2026" where the newer one renders "2026-11-01".
                        // A string compare here reports a false failure and then the
                        // raw-fill fallback overwrites a date that was already correct.
                        if (displayedDateMatches(picked, { year, month, day })) return;
                        log(`Date picker value "${picked}" != expected ${year}-${month}-${day}. Falling back to fill.`);
                    }
                }
            }
        } catch (e) {
            log(`Date picker interaction failed: ${e.message}. Falling back to manual fill.`);
        }
        await closeSchedulePopup(page, CALENDAR_WRAPPER, log);
    }


    await input.fill('');
    await input.type(value, { delay: 50 });
    await input.evaluate((el, val) => {
        el.value = val;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('blur', { bubbles: true }));
    }, value).catch(() => null);
    await input.press('Enter').catch(() => null);
    await input.press('Tab').catch(() => null);
    await page.waitForTimeout(1000);

    const actualValue = await input.inputValue().catch(() => '');
    log(`${label} input value after fill: ${actualValue || '<empty>'}`);
}

// Read the date/time inputs back after filling and make sure they hold what we
// meant to schedule. Throws on mismatch so the caller can refuse to post a video
// whose schedule did not take (instead of publishing at TikTok's default time).
async function verifyScheduleApplied(page, scheduleInputs, dateValue, timeValue, log) {
    const readInput = async (meta) => {
        if (!meta || meta.mode === 'picker' || typeof meta.index !== 'number') return null;
        return page.locator('input.TUXTextInputCore-input:visible').nth(meta.index)
            .inputValue().catch(() => null);
    };
    const problems = [];

    const actualDate = await readInput(scheduleInputs.date);
    const dateParts = parseScheduleDateValue(dateValue);
    if (actualDate !== null && isValidScheduleDateParts(dateParts) && !displayedDateMatches(actualDate, dateParts)) {
        problems.push(`date shows "${actualDate}", expected "${dateValue}"`);
    }

    const actualTime = await readInput(scheduleInputs.time);
    const [hourRaw, minuteRaw = ''] = String(timeValue).split(':');
    let hour = Number(hourRaw);
    const minute = Number(minuteRaw.slice(0, 2));
    if (/pm/i.test(timeValue) && hour < 12) hour += 12;
    if (/am/i.test(timeValue) && hour === 12) hour = 0;
    if (actualTime !== null && Number.isFinite(hour) && Number.isFinite(minute)
        && !displayedTimeMatches(actualTime, { hour, minute })) {
        problems.push(`time shows "${actualTime}", expected "${timeValue}"`);
    }

    if (problems.length) {
        throw new Error(`Schedule verification failed: ${problems.join('; ')}`);
    }
    log(`Schedule verified: date="${actualDate ?? 'n/a'}" time="${actualTime ?? 'n/a'}".`);
}

async function runSingleProfile(profile, limitUploads = false, uploadLimitCount = 0, forceUploadAll = false, specificFile = null) {
    if (runningProfiles.has(profile.id)) {
        return { success: false, uploadedCount: 0, error: 'Already running', profileId: profile.id, profileName: profile.name };
    }
    runningProfiles.add(profile.id);

    console.log(`[${profile.name}] Starting automation...`);
    db.prepare('UPDATE profiles SET status = ?, last_run = ? WHERE id = ?').run('uploading', new Date().toISOString(), profile.id);

    let uploadedCount = 0;
    try {
        const videoFolder = profile.video_folder || getConfig('videoFolder', UPLOADS_DIR);
        let videos = [];
        try {
            if (specificFile) {
                // Single-file mode: only upload this specific file
                if (fs.existsSync(specificFile)) {
                    videos = [path.basename(specificFile)];
                    console.log(`[${profile.name}] Single-file mode: uploading ${specificFile}`);
                } else {
                    console.error(`[${profile.name}] Specific file not found: ${specificFile}`);
                }
            } else {
                if (!fs.existsSync(videoFolder)) {
                    console.error(`[${profile.name}] Video folder does not exist: ${videoFolder}`);
                    db.prepare('UPDATE profiles SET status = ? WHERE id = ?').run('error', profile.id);
                    return { success: false, uploadedCount: 0, error: 'Video folder does not exist', profileId: profile.id, profileName: profile.name };
                }
                videos = fs.readdirSync(videoFolder).filter(file => {
                    const ext = path.extname(file).toLowerCase();
                    return ext === '.mp4' || ext === '.mov' || ext === '.webm';
                });
                console.log(`[${profile.name}] Found ${videos.length} videos in ${videoFolder}`);
            }
        } catch (e) {
            console.error(`[${profile.name}] Folder error:`, e.message);
        }

        // Determine the actual folder to use (specificFile may be in a different folder)
        const actualFolder = specificFile ? path.dirname(specificFile) : videoFolder;

        // Always open browser to allow login/session management
        uploadedCount = await uploadVideo(profile, actualFolder, videos, limitUploads, uploadLimitCount, forceUploadAll);

        if (uploadedCount > 0) {
            db.prepare('UPDATE profiles SET status = ? WHERE id = ?').run('success', profile.id);
            return { success: true, uploadedCount, profileId: profile.id, profileName: profile.name };
        } else if (videos.length === 0) {
            db.prepare('UPDATE profiles SET status = ? WHERE id = ?').run('idle', profile.id);
            return { success: false, uploadedCount: 0, error: 'No videos in folder', profileId: profile.id, profileName: profile.name };
        } else {
            db.prepare('UPDATE profiles SET status = ? WHERE id = ?').run('no_videos', profile.id);
            return { success: false, uploadedCount: 0, error: 'No videos uploaded', profileId: profile.id, profileName: profile.name };
        }
    } catch (error) {
        console.error(`[${profile.name}] Automation error:`, error);
        db.prepare('UPDATE profiles SET status = ? WHERE id = ?').run('error', profile.id);
        return { success: false, uploadedCount: 0, error: error.message || 'Automation error', profileId: profile.id, profileName: profile.name };
    } finally {
        runningProfiles.delete(profile.id);
        setTimeout(() => {
            if (!runningProfiles.has(profile.id)) {
                db.prepare('UPDATE profiles SET status = ? WHERE id = ?').run('idle', profile.id);
            }
        }, 30000);
    }
}

const TELEGRAM_TOKEN = "7952619216:AAFO_cgfDyV1TRism4j7shaaTIgGdtxF6pU";
const TELEGRAM_CHAT_ID = "1370074402";

async function sendTelegramNotification(message) {
    try {
        const url = `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`;
        await axios.post(url, {
            chat_id: TELEGRAM_CHAT_ID,
            text: message,
            parse_mode: 'HTML'
        });
        console.log(`[Telegram] Message sent: ${message.replace(/<[^>]*>/g, '')}`);
    } catch (err) {
        console.error('Failed to send Telegram notification:', err.message);
    }
}

async function dismissOnboardingModals(page, log) {
    // Phase 1: Instant detection via page.evaluate (no timeout waits)
    // Check if ANY known onboarding modal/tooltip exists. If nothing, return immediately.
    let modalsFound = false;

    try {
        const detection = await page.evaluate(() => {
            const found = [];

            // Check TUXModal (e.g., "Turn on automatic content checks?")
            const tuxModal = document.querySelector('div.TUXModal');
            if (tuxModal) {
                const rect = tuxModal.getBoundingClientRect();
                const style = window.getComputedStyle(tuxModal);
                if (rect.width > 50 && rect.height > 20 &&
                    style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0') {
                    const cancelBtn = tuxModal.querySelector('button');
                    const btns = Array.from(tuxModal.querySelectorAll('button')).map(b => b.textContent.trim());
                    found.push({ type: 'TUXModal', buttons: btns });
                }
            }

            // Check tutorial tooltip ("New editing features added")
            const tutorialTips = document.querySelectorAll('[class*="tutorial-tooltip"], .react-joyride__tooltip');
            for (const tip of tutorialTips) {
                const rect = tip.getBoundingClientRect();
                const style = window.getComputedStyle(tip);
                if (rect.width > 50 && rect.height > 20 &&
                    style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0') {
                    const btns = Array.from(tip.querySelectorAll('button')).map(b => b.textContent.trim());
                    found.push({ type: 'tutorial-tooltip', buttons: btns });
                    break;
                }
            }

            // Check editor guide tooltip ("Phone mode")
            const guideTips = document.querySelectorAll('[class*="editor-guide"]');
            for (const tip of guideTips) {
                const rect = tip.getBoundingClientRect();
                const style = window.getComputedStyle(tip);
                if (rect.width > 50 && rect.height > 20 &&
                    style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0') {
                    const btns = Array.from(tip.querySelectorAll('button')).map(b => b.textContent.trim());
                    found.push({ type: 'editor-guide', buttons: btns });
                    break;
                }
            }

            // Check for any joyride tooltip (not in tutorial above)
            const joyrides = document.querySelectorAll('[class*="joyride"], [data-joyride]');
            for (const jr of joyrides) {
                const rect = jr.getBoundingClientRect();
                const style = window.getComputedStyle(jr);
                if (rect.width > 50 && rect.height > 20 &&
                    style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0') {
                    const btns = Array.from(jr.querySelectorAll('button')).map(b => b.textContent.trim());
                    found.push({ type: 'joyride', buttons: btns });
                    break;
                }
            }

            // Check for sound guide callouts ("Use these sounds to prevent your 1 Minute+...")
            const soundGuides = document.querySelectorAll('[class*="DivGuideContainer"], [class*="GuideContainer"]');
            for (const sg of soundGuides) {
                const rect = sg.getBoundingClientRect();
                const style = window.getComputedStyle(sg);
                if (rect.width > 50 && rect.height > 20 &&
                    style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0') {
                    found.push({ type: 'sound-guide', buttons: [] });
                    break;
                }
            }

            return found;
        });

        if (detection.length === 0) {
            // No onboarding modals detected — skip all dismissal attempts
            return;
        }

        modalsFound = true;
        log(`Detected ${detection.length} onboarding modal(s): ${detection.map(d => d.type + '(' + (d.buttons ? d.buttons.join(',') : '') + ')').join('; ')}`);

    } catch (e) {
        // evaluate failed (page might be closing/navigating). Skip.
        return;
    }

    // Phase 2: Only if modals detected, dismiss them with targeted selectors

    // 1. TUXModal (e.g., "Turn on automatic content checks?" -> ALWAYS Cancel, "Allow video uploads on mobile?" -> Got it)
    try {
        const tuxModal = await page.$('div.TUXModal');
        if (tuxModal && await tuxModal.isVisible()) {
            const text = await tuxModal.innerText().catch(() => '');
            if (text.includes("automatic content checks") || text.includes("content checks")) {
                const cancelBtn = await tuxModal.$('button:has-text("Cancel")');
                if (cancelBtn) {
                    log('✅ Dismissing "Turn on automatic content checks" → Cancel');
                    await cancelBtn.click();
                    await page.waitForTimeout(800);
                }
            } else if (text.includes("Discard this post") || text.includes("discarded permanently")) {
                const notNowBtn = await tuxModal.$('button:has-text("Not now")');
                if (notNowBtn && await notNowBtn.isVisible()) {
                    log('✅ Dismissing "Discard this post?" → Not now');
                    await notNowBtn.click();
                    await page.waitForTimeout(800);
                } else {
                    const discardBtn = await tuxModal.$('button:has-text("Discard")');
                    if (discardBtn && await discardBtn.isVisible()) {
                        log('✅ Dismissing "Discard this post?" → Discard');
                        await discardBtn.click();
                        await page.waitForTimeout(800);
                    }
                }
            } else {
                const modalBtns = ['button:has-text("Got it")', 'button:has-text("Allow")', 'button:has-text("Not now")', 'button:has-text("Cancel")', 'button:has-text("Skip")'];
                for (const btnSel of modalBtns) {
                    const el = await tuxModal.$(btnSel).catch(() => null);
                    if (el && await el.isVisible()) {
                        log(`✅ Dismissing TUXModal → ${btnSel}`);
                        await el.click();
                        await page.waitForTimeout(800);
                        break;
                    }
                }
            }
        }
    } catch (e) { /* not found */ }

    // 2. Tutorial tooltip: "New editing features added" → Got it
    try {
        const el = await page.waitForSelector(
            '[class*="tutorial-tooltip"] button:has-text("Got it"), .react-joyride__tooltip button:has-text("Got it")',
            { timeout: 3000 }
        );
        if (el) {
            log('✅ Dismissing tutorial/joyride tooltip → Got it');
            await el.click();
            await page.waitForTimeout(800);

            // Joyride may have multiple steps
            try {
                const el2 = await page.waitForSelector(
                    '[class*="joyride"] button:has-text("Got it")',
                    { timeout: 2000 }
                );
                if (el2) {
                    log('✅ Dismissing joyride step 2 → Got it');
                    await el2.click();
                    await page.waitForTimeout(500);
                }
            } catch (e) { /* no second step */ }
        }
    } catch (e) { /* not found */ }

    // 3. Editor guide tooltip: "Phone mode" → Got it
    try {
        const el = await page.waitForSelector(
            '[class*="editor-guide"] button:has-text("Got it")',
            { timeout: 3000 }
        );
        if (el) {
            log('✅ Dismissing editor guide tooltip → Got it');
            await el.click();
            await page.waitForTimeout(800);
        }
    } catch (e) { /* not found */ }

    // 4. Sound guide callout ("Use these sounds...") → click or press Escape
    try {
        const sgEl = await page.waitForSelector('[class*="DivGuideContainer"], [class*="GuideContainer"]', { timeout: 1500 }).catch(() => null);
        if (sgEl && await sgEl.isVisible()) {
            log('✅ Dismissing sound guide callout ("Use these sounds...")');
            await sgEl.click().catch(() => null);
            await page.keyboard.press('Escape').catch(() => null);
            await page.waitForTimeout(500);
        }
    } catch (e) { /* not found */ }
}

/**
 * Kiểm tra trang TikTok Studio Content để xem video đầu tiên có đang scheduled không.
 * Thử lại (retry) nhiều lần nếu trang load chậm, có lỗi network hoặc bị popup chắn.
 * Nếu chưa upload video nào (hiển thị nút "Upload first video" / "Upload video" / empty state) thì vào thẳng màn upload.
 * Chỉ khi đã load và đọc thành công màn content mới trả về kết quả (Date hoặc null).
 * Nếu thử lại tối đa maxAttempts lần mà vẫn lỗi thì ném ra Error để dừng upload an toàn.
 */
async function checkExistingScheduledTime(page, log, maxAttempts = 5) {
    log(`Checking TikTok Studio Content for existing scheduled videos (max ${maxAttempts} attempts)...`);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            log(`[Content Check Attempt ${attempt}/${maxAttempts}] Navigating to TikTok Studio Content...`);
            await page.goto('https://www.tiktok.com/tiktokstudio/content', {
                waitUntil: 'domcontentloaded',
                timeout: 30000
            });
            await page.waitForTimeout(3000);

            // Tự động đóng các popup có thể xuất hiện chắn màn hình
            await dismissPopups(page).catch(() => null);

            // Kiểm tra xem có bị redirect sang login không
            if (page.url().includes('login') || page.url().includes('passport')) {
                throw new Error('Redirected to login page while checking content list.');
            }

            // Selector tổng hợp cho cả danh sách video và trạng thái trống (Upload first video / No content)
            const combinedSelector = [
                '[data-tt="components_PublishStageLabel_FlexCenter"]',
                '[data-tt="components_PublishStageLabel_TUXText"]',
                'button:has-text("Upload first video")',
                'button:has-text("Upload video")',
                'a:has-text("Upload video")',
                'a:has-text("Upload first video")',
                'div:has-text("Upload video to get started")',
                'div:has-text("Upload your first video")',
                'div:has-text("No content")',
                'div:has-text("No videos")',
                'table',
                '[class*="Table"]',
                '[class*="content-list"]',
                '[data-e2e="studio-content-list"]'
            ].join(', ');

            // Đợi 1 trong các phần tử xuất hiện (tối đa 15s)
            await page.waitForSelector(combinedSelector, { timeout: 15000, state: 'attached' });

            // UI cũ: label nằm trong FlexCenter (có icon Alarm khi scheduled).
            // UI mới (một số nick): chỉ còn span TUXText, vd "Oct 30, 10:10 PM (GMT+7) Saigon".
            const flexCenterLabel = page.locator('[data-tt="components_PublishStageLabel_FlexCenter"]').first();
            const tuxTextLabel = page.locator('[data-tt="components_PublishStageLabel_TUXText"]').first();
            const flexCenterCount = await flexCenterLabel.count().catch(() => 0);
            const tuxTextCount = await tuxTextLabel.count().catch(() => 0);
            const statusLabelCount = flexCenterCount + tuxTextCount;

            const uploadFirstVideoBtn = page.locator('button:has-text("Upload first video"), button:has-text("Upload video"), a:has-text("Upload video"), a:has-text("Upload first video"), div:has-text("Upload video to get started"), div:has-text("Upload your first video"), div:has-text("No content"), div:has-text("No videos")').first();
            const isUploadFirstVisible = await uploadFirstVideoBtn.isVisible().catch(() => false);

            if (isUploadFirstVisible || statusLabelCount === 0) {
                log('[Content Check] No uploaded videos found ("Upload first video" / empty state detected). Entering upload flow immediately.');
                return null;
            }

            // Lấy text thời gian: ưu tiên TUXText bên trong FlexCenter (UI cũ), fallback TUXText độc lập (UI mới)
            const timeEl = flexCenterCount > 0
                ? flexCenterLabel.locator('[data-tt="components_PublishStageLabel_TUXText"]').first()
                : tuxTextLabel;
            await timeEl.waitFor({ timeout: 5000, state: 'visible' }).catch(() => null);
            const timeText = ((await timeEl.textContent().catch(() => '')) || '').trim();

            // Scheduled nếu có icon Alarm (UI cũ) hoặc label kèm timezone (UI mới không còn icon).
            //
            // KHÔNG dùng /\d{1,2}:\d{2}/ ở đây: video ĐÃ public cũng hiện giờ
            // ("Nov 1, 12:25 AM"), nên mọi video đã đăng đều bị coi là đang lên lịch
            // và luồng upload lấy nhầm giờ public đó làm mốc. Chỉ video lên lịch mới
            // kèm timezone: "Nov 1, 12:50 AM (GMT+7) Saigon".
            const hasAlarm = flexCenterCount > 0
                && (await flexCenterLabel.locator('[data-testid="Alarm"]').count().catch(() => 0)) > 0;
            const hasTimezone = looksLikeScheduledLabel(timeText);

            if (!isScheduledStatusLabel({ hasAlarmIcon: hasAlarm, labelText: timeText })) {
                log(`Top video is Public / not scheduled (label: "${timeText}"). Using default upload flow (video 1 = immediate publish).`);
                return null;
            }

            log(`Found scheduled video with time: "${timeText}" (${hasAlarm ? 'Alarm icon' : 'timezone suffix'})`);

            if (!timeText) {
                throw new Error('Scheduled time text is empty.');
            }

            // Parse "Jul 13, 3:30 PM" hoặc "Jul 13, 15:30" hoặc "06/09 02:30" thành Date
            const parsed = parseTikTokContentTimeText(timeText);
            if (!parsed || Number.isNaN(parsed.getTime())) {
                throw new Error(`Failed to parse scheduled time text: "${timeText}".`);
            }

            // The content list is ordered by creation, NOT by schedule time, so the
            // top row is not necessarily the latest slot. Scan every visible row and
            // use the latest scheduled time as the base, otherwise a single video
            // with a wrong/default time at the top makes the whole batch jump days.
            let base = parsed;
            try {
                const rows = await page.evaluate(() => {
                    const out = [];
                    document.querySelectorAll('[data-tt="components_PublishStageLabel_TUXText"]').forEach((el) => {
                        const fc = el.closest('[data-tt="components_PublishStageLabel_FlexCenter"]');
                        out.push({
                            text: (el.textContent || '').trim(),
                            alarm: !!(fc && fc.querySelector('[data-testid="Alarm"]'))
                        });
                    });
                    return out;
                });
                let scanned = 0;
                for (const row of rows) {
                    if (!row.text || !isScheduledStatusLabel({ hasAlarmIcon: row.alarm, labelText: row.text })) continue;
                    const t = parseTikTokContentTimeText(row.text);
                    if (!t || Number.isNaN(t.getTime())) continue;
                    scanned++;
                    if (t.getTime() > base.getTime()) base = t;
                }
                if (base.getTime() !== parsed.getTime()) {
                    log(`Latest scheduled video ${base.toISOString()} is later than the top row ${parsed.toISOString()} (scanned ${scanned} scheduled rows). Using the latest as base.`);
                } else {
                    log(`Scanned ${scanned} scheduled rows; top row is already the latest.`);
                }
            } catch (scanErr) {
                log(`Could not scan all rows for the latest schedule (${scanErr.message}); using top row.`);
            }

            log(`Existing schedule detected! Base time: ${base.toISOString()}`);
            return base;
        } catch (e) {
            log(`[Content Check Attempt ${attempt}/${maxAttempts}] Failed: ${e.message}`);
            if (attempt < maxAttempts) {
                log(`Retrying content check (attempt ${attempt + 1}/${maxAttempts}) in 3 seconds...`);
                await page.waitForTimeout(3000);
                await dismissPopups(page).catch(() => null);
                await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => null);
            } else {
                throw new Error(`Failed to load TikTok Studio Content page after ${maxAttempts} attempts: ${e.message}`);
            }
        }
    }
}

async function uploadVideo(profile, videoFolder, videos, limitUploads = false, uploadLimitCount = 0, forceUploadAll = false) {
    const userDataDir = path.join(PROFILES_DIR, profile.name);
    let uploadedCount = 0;
    let lastScheduledTime = null;
    let hasExistingSchedule = false;

    const browserOptions = buildBrowserLaunchOptions(profile, {
        parseProxy,
        log: (msg) => console.log(`[${profile.name}] ${msg}`)
    });

    const browser = await launchProfileBrowser(userDataDir, profile, browserOptions);
    await applyProfileFingerprint(browser, profile);
    await injectProfileCookies(browser, profile);

    const log = (msg) => {
        const entry = `[${new Date().toISOString()}] [${profile.name}] ${msg}\n`;
        console.log(entry.trim());
        try {
            fs.appendFileSync(path.join(__dirname, 'automation.log'), entry);
        } catch (e) {
            console.error('Failed to write to log file:', e.message);
        }
    };

    try {
        let page = await browser.newPage();
        log(`Automation started for profile: ${profile.name}`);

        if (videos.length === 0) {
            log(`No compatible videos found in ${videoFolder}. Skipping.`);
            await browser.close();
            return 0;
        }

        const maxUploads = forceUploadAll
            ? videos.length
            : (limitUploads && uploadLimitCount > 0)
                ? uploadLimitCount
                : (profile.is_scheduled === 1 && profile.upload_count > 0)
                    ? profile.upload_count
                    : videos.length;
        const uploadLimit = Math.min(videos.length, maxUploads);

        // --- Check for existing scheduled videos before starting upload loop ---
        if (profile.auto_increment_schedule) {
            const existingTime = await checkExistingScheduledTime(page, log);
            if (existingTime) {
                lastScheduledTime = existingTime;
                hasExistingSchedule = true;
                log(`Existing schedule detected. ALL ${Math.min(videos.length, maxUploads)} videos will be scheduled from base: ${existingTime.toISOString()}`);
            }
        }
        // --- End content check ---

        for (let i = 0; i < videos.length; i++) {
            if (uploadedCount >= maxUploads) {
                log(`Reached target upload count: ${uploadedCount}. Stopping.`);
                break;
            }
            const videoFileName = videos[i];
            const videoPath = path.join(videoFolder, videoFileName);

            log(`Processing video ${i + 1}/${videos.length}: ${videoFileName}`);

            // Navigate to upload page with active polling
            let initialized = false;
            for (let attempt = 1; attempt <= 3; attempt++) {
                try {
                    log(`Navigating to upload page (Attempt ${attempt}/3)...`);
                    await page.goto('https://www.tiktok.com/tiktokstudio/upload', {
                        waitUntil: 'domcontentloaded',
                        timeout: 30000
                    });

                    log(`Active polling for upload components...`);
                    // Smart polling loop: check every 1s for up to 30s
                    for (let poll = 0; poll < 30; poll++) {
                        log(`[Poll #${poll}] Checking isLogin...`);
                        const isLogin = page.url().includes('login') || page.url().includes('passport');
                        if (isLogin) {
                            log(`Redirected to login page. Please log in.`);
                            initialized = true; // Still "initialized" in terms of navigation, but with warning
                            break;
                        }

                        log(`[Poll #${poll}] Checking input[type="file"]...`);
                        const hasInput = await page.locator('input[type="file"]').count().then(c => c > 0).catch(() => false);
                        
                        log(`[Poll #${poll}] Checking buttons...`);
                        const hasButton = await page.locator('button.upload-stage-btn, .upload-stage-btn, [data-e2e="upload-video-button"]').count().then(c => c > 0).catch(() => false);

                        log(`[Poll #${poll}] Check done: hasInput=${hasInput}, hasButton=${hasButton}`);
                        if (hasButton || hasInput) {
                            log(`Components detected via polling.`);
                            initialized = true;
                            break;
                        }
                        log(`[Poll #${poll}] Waiting 1s...`);
                        await page.waitForTimeout(1000);
                        log(`[Poll #${poll}] Wait done.`);
                    }

                    if (initialized) break;
                } catch (e) {
                    log(`Attempt ${attempt} failed: ${e.message}`);
                    if (attempt < 3) {
                        await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => null);
                    }
                }
            }

            if (!initialized) {
                throw new Error('Upload page components not found. Page might be too slow or blocked.');
            }

            log(`Selecting file...`);
            let uploaded = false;

            // Strategy 1: Intercept filechooser with fast fallback
            // Only use specific selectors that are known to work on TikTok's upload page
            // Broad selectors like button[class*="upload"] can match wrong buttons (e.g. avatar upload)
            const uploadButtonSelectors = [
                'button.upload-stage-btn',
                '[data-e2e="upload-video-button"]',
            ];
            for (const sel of uploadButtonSelectors) {
                try {
                    const el = await page.waitForSelector(sel, { timeout: 200, state: 'visible' }).catch(() => null);
                    if (el) {
                        log(`Found upload button: ${sel}. Intercepting filechooser...`);
                        const [fileChooser] = await Promise.all([
                            page.waitForEvent('filechooser', { timeout: 5000 }),
                            el.click()
                        ]);
                        await fileChooser.setFiles(videoPath);
                        log(`Strategy 1 success via ${sel}`);
                        uploaded = true;
                        break;
                    }
                } catch (e) { /* filechooser didn't fire in 5s → try next selector */ }
            }

            if (!uploaded) {
                log(`Strategy 2: unhide input and setInputFiles...`);
                try {
                    await page.evaluate(() => {
                        const input = document.querySelector('input[type="file"]');
                        if (input) {
                            input.style.display = 'block';
                            input.style.visibility = 'visible';
                            input.style.opacity = '1';
                            input.style.position = 'fixed';
                            input.style.top = '0';
                            input.style.left = '0';
                            input.style.zIndex = '99999';
                        }
                    });
                    await page.waitForTimeout(500);
                    const [fileChooser] = await Promise.all([
                        page.waitForEvent('filechooser', { timeout: 5000 }),
                        page.click('input[type="file"]')
                    ]);
                    await fileChooser.setFiles(videoPath);
                    log(`Strategy 2 success`);
                    uploaded = true;
                } catch (e) { }
            }

            if (!uploaded) throw new Error('Could not find file input or upload button');

            log(`Video file selection complete. Waiting for UI...`);
            await page.waitForTimeout(3000);

            // Dismiss any onboarding modals that may appear after file selection
            await dismissOnboardingModals(page, log);
            await dismissPopups(page);
            await page.waitForTimeout(1000);
            // Gọi lần 2 để đảm bảo popup đã được dismiss (popup có thể xuất hiện chậm)
            await dismissPopups(page);

            // Wait for upload to complete (Cancel button detaches)
            // Chạy dismissPopups liên tục trong khi đợi để tránh popup block upload
            try {
                const uploadCompletedPromise = (async () => {
                    // Đợi Cancel button của upload progress xuất hiện trước
                    const uploadProgressCancel = page.locator('.upload-progress button:has-text("Cancel"), [class*="upload"] button:has-text("Cancel"), button[class*="cancel"]').first();
                    // Nếu không tìm thấy cancel của progress, dùng fallback: detect upload done bằng cách kiểm tra Post button available
                    let cancelDetected = false;
                    try {
                        await uploadProgressCancel.waitFor({ state: 'visible', timeout: 10000 });
                        cancelDetected = true;
                    } catch (_) { /* no specific upload cancel found */ }

                    // Loop dismiss popups mỗi 2s trong khi đợi Post button ready
                    for (let i = 0; i < 600; i++) { // max 20 phút
                        await page.waitForTimeout(2000);
                        await dismissPopups(page);
                        await dismissOnboardingModals(page, log);

                        // Kiểm tra upload xong: Post button enabled và Cancel của upload progress biến mất
                        const postBtn = await page.$('button[data-e2e="post_video_button"]:not([disabled]), button.common-button-post-video:not([disabled])');
                        if (postBtn && await postBtn.isVisible()) {
                            log('Upload complete (Post button is enabled and visible).');
                            break;
                        }
                    }
                })();

                await uploadCompletedPromise;
                await page.waitForTimeout(2000);

                // Dismiss popups & tooltips that appeared after video upload completion
                await dismissOnboardingModals(page, log);
                await dismissPopups(page);
            } catch (e) {
                log(`Wait for upload completion timed out or failed: ${e.message}`);
            }

            // --- NEW TASKS: Clear Title & Add Sound ---
            try {
                log(`Waiting for upload UI components...`);
                await page.waitForSelector('.video-info-container, textarea, .DraftEditor-root, button:has-text("Edit video"), [data-button-name="sounds"], button:has-text("Post")', { timeout: 60000 });
                await page.waitForTimeout(5000);

                const shouldRemoveTitle = Number(profile.remove_title) === 1;
                if (shouldRemoveTitle) {
                    log(`Task 1: Clearing title/caption...`);
                    const captionSelectors = ['textarea', '.DraftEditor-root', '[role="textbox"]', '[contenteditable="true"]', '.public-DraftEditor-content', '[data-e2e="caption-edit-container"]'];
                    for (const sel of captionSelectors) {
                        try {
                            const caption = await page.waitForSelector(sel, { timeout: 200, state: 'visible' }).catch(() => null);
                            if (caption) {
                                log(`Found caption field: ${sel}. Clearing text...`);
                                await caption.focus();
                                await caption.click({ clickCount: 3 });
                                await page.keyboard.press('Control+A');
                                await page.keyboard.press('Meta+A');
                                await page.keyboard.press('Backspace');
                                await page.waitForTimeout(500);
                                log(`Caption clearing attempt finished.`);
                            }
                        } catch (e) { }
                    }
                } else {
                    log(`remove_title tắt: Giữ lại tiêu đề video.`);
                }
            } catch (e) {
                log(`Clear title failed: ${e.message}`);
                await page.screenshot({ path: path.join(__dirname, `debug_${profile.name}_task_fail.png`) }).catch(() => null);
            }
            // --- END CLEAR TITLE ---

            // --- TASK: Add Sound (Set Music) ---
            const useSetMusic = Number(profile.set_music) === 1;
            if (useSetMusic) {
                try {
                    log(`Task 2: Waiting for Sounds panel button to be fully enabled and ready...`);

                    // Clear any onboarding / joyride overlays that might block clicking Edit Video
                    await dismissOnboardingModals(page, log);
                    await dismissPopups(page);

                    let soundsBtn = null;
                    try {
                        soundsBtn = await page.waitForSelector(
                            'button[data-button-name="sounds"]:not([disabled])',
                            { timeout: 60000, state: 'visible' }
                        );
                        log(`Sounds button is visible and enabled.`);
                    } catch (e) {
                        log(`Sounds button not found directly or still disabled: ${e.message}`);
                        // Try clicking Edit Video first to reveal the sounds button
                        const editButton = await page.$('button:has-text("Edit video"), .edit-video-btn, [data-e2e="edit-video-button"], button:has-text("Edit")');
                        if (editButton && await editButton.isVisible()) {
                            log(`Clicking Edit Video button...`);
                            await editButton.click({ force: true }).catch(() => editButton.click());
                            soundsBtn = await page.waitForSelector(
                                'button[data-button-name="sounds"]:not([disabled])',
                                { timeout: 30000, state: 'visible' }
                            ).catch(() => null);
                        }
                    }

                    if (soundsBtn) {
                        log(`Opening Sounds panel...`);
                        await soundsBtn.click();
                        await page.waitForTimeout(1500);

                        // Dismiss guide tooltips (e.g. "Phone mode" -> Got it) and any editor popups
                        await dismissOnboardingModals(page, log);
                        await dismissPopups(page);

                        // Screenshot before search
                        await page.screenshot({ path: path.join(__dirname, `debug_${profile.name}_sounds_panel.png`) }).catch(() => null);

                        // Search for music using profile.music_search instead of clicking Favorites tab
                        const rawMusicSearch = (profile.music_search || '').trim();
                        const musicList = rawMusicSearch ? rawMusicSearch.split(',').map(s => s.trim()).filter(Boolean) : [];
                        const searchTerm = musicList.length > 0 ? musicList[i % musicList.length] : '';
                        if (!searchTerm) {
                            log('WARNING: profile.music_search is empty. Skipping sound edit.');
                        } else {
                            const musicIndexInfo = musicList.length > 1 ? ` [Bài ${(i % musicList.length) + 1}/${musicList.length}]` : '';
                            log(`Searching for music${musicIndexInfo}: "${searchTerm}"`);

                            // Wait for search input to appear in Sounds panel (no hardcoded wait)
                            const searchInputSelectors = [
                                'input[placeholder="Search sounds"]',
                                'input[placeholder*="sound" i]',
                                'input[placeholder*="music" i]',
                            ];

                            let searchInput = null;
                            for (let i = 0; i < 30; i++) {
                                for (const sel of searchInputSelectors) {
                                    try {
                                        const el = await page.$(sel);
                                        if (el && await el.isVisible()) {
                                            searchInput = el;
                                            log(`Found search input via: ${sel}`);
                                            break;
                                        }
                                    } catch (err) {}
                                }
                                if (searchInput) break;
                                await page.waitForTimeout(1000);
                            }

                            if (!searchInput) {
                                log('ERROR: Search input not found in Sounds panel');
                                await page.screenshot({ path: path.join(__dirname, `debug_${profile.name}_no_search.png`) }).catch(() => null);
                            } else {
                                log('Sounds panel ready. Waiting 4 seconds for UI stability before typing...');
                                await page.waitForTimeout(4000);

                                // Fill search term and trigger search
                                log(`Setting search term: "${searchTerm}"`);
                                await searchInput.focus();
                                await searchInput.click();
                                await page.keyboard.type(searchTerm, { delay: 30 });
                                log('Search term filled, waiting for suggestions...');
                                await page.waitForTimeout(2000);

                                await page.keyboard.press('Enter');
                                log('Enter pressed, waiting for new search results to load...');

                                 // Wait a moment for TikTok to switch to loading state
                                 await page.waitForTimeout(1000);

                                try {
                                    await page.waitForSelector('div[role="listitem"][data-item-id], .MusicPanelSearchResultList__empty', { timeout: 30000 });
                                    log('Search results refreshed or empty state detected.');
                                } catch (e) {
                                    log('Wait for search results timed out or failed. Proceeding anyway...');
                                }
                                await page.waitForTimeout(2000); // Short stabilization wait after refresh

                                await page.screenshot({ path: path.join(__dirname, `debug_${profile.name}_search_results.png`) }).catch(() => null);

                                let soundAdded = false;
                                try {
                                    const emptyResult = await page.$('.MusicPanelSearchResultList__empty');
                                    const firstItem = await page.$('div[role="listitem"][data-item-id]');

                                    if (emptyResult || !firstItem) {
                                        log('WARNING: No search results found (empty list or no first item). Triggering Recent fallback...');
                                        await page.screenshot({ path: path.join(__dirname, `debug_${profile.name}_no_results.png`) }).catch(() => null);

                                        // Click the 'x' icon in search music
                                        const clearBtn = await page.$('[data-icon="x-circle-fill"], svg[data-icon="x-circle-fill"]');
                                        if (clearBtn) {
                                            log('Clicking x icon to clear search...');
                                            await clearBtn.click();
                                        } else {
                                            log('x-circle-fill icon not found, using keyboard selectAll+Backspace...');
                                            await searchInput.focus();
                                            await searchInput.click({ clickCount: 3 });
                                            await page.keyboard.press('Control+A');
                                            await page.keyboard.press('Backspace');
                                        }
                                        await page.waitForTimeout(1500);

                                        // Click Recent tab
                                        log('Looking for Recent tab...');
                                        let recentTab = null;
                                        const recentSelectors = [
                                            'div[role="tab"]:has-text("Recent")',
                                            'div[role="tab"]:has-text("Gần đây")',
                                            'div[role="tab"]:has-text("recent")',
                                            'div[role="tab"]:has-text("gần đây")',
                                            'span:has-text("Recent")',
                                            'span:has-text("Gần đây")',
                                            'button:has-text("Recent")',
                                            'button:has-text("Gần đây")',
                                            'span:has-text("Recents")',
                                            'button:has-text("Recents")',
                                        ];
                                        for (const sel of recentSelectors) {
                                            try {
                                                recentTab = await page.waitForSelector(sel, { timeout: 1500, state: 'visible' }).catch(() => null);
                                                if (recentTab) {
                                                    log(`Found Recent tab via selector: ${sel}`);
                                                    break;
                                                }
                                            } catch (err) {}
                                        }

                                        if (recentTab) {
                                            log('Clicking Recent tab...');
                                            await recentTab.click();
                                            await page.waitForTimeout(3000); // Wait for recent list to load

                                            // Click the first record in recent list
                                            const firstRecentItem = await page.$('div[role="listitem"][data-item-id]');
                                            if (firstRecentItem) {
                                                log('Found first recent result. Looking for plus button...');
                                                const icon = await firstRecentItem.$('[data-icon="plus-bold"]');
                                                if (icon) {
                                                    log(`Found plus icon inside recent item. Finding parent button...`);
                                                    const parentButton = await icon.evaluateHandle(el => el.closest('button') || el);
                                                    await parentButton.scrollIntoViewIfNeeded();
                                                    await parentButton.click({ force: true });
                                                    log(`Sound added via Recent tab first result.`);
                                                    soundAdded = true;

                                                    // Enter -50 in the PropSettingInput
                                                    log(`Waiting for PropSettingInput to appear...`);
                                                    await page.waitForTimeout(800);
                                                    const propInput = await page.waitForSelector(
                                                        'input.PropSettingInput__input, input[class*="PropSettingInput"]',
                                                        { timeout: 3000, state: 'visible' }
                                                    ).catch(() => null);
                                                    if (propInput) {
                                                        log(`Found PropSettingInput. Entering -50...`);
                                                        await propInput.click({ clickCount: 3 });
                                                        await propInput.fill('-50');
                                                        await page.keyboard.press('Enter');
                                                        log(`Entered -50 into PropSettingInput.`);
                                                    }
                                                } else {
                                                    log('Plus button not found in first favorites result.');
                                                }
                                            } else {
                                                log('WARNING: No items found in Favorites tab.');
                                            }
                                        } else {
                                            log('ERROR: Favorites tab not found.');
                                        }
                                    } else {
                                        log('Found first search result. Looking for plus button...');
                                        const icon = await firstItem.$('[data-icon="plus-bold"]');
                                        if (icon) {
                                            log(`Found plus icon inside music item. Finding parent button...`);
                                            const parentButton = await icon.evaluateHandle(el => el.closest('button') || el);
                                            await parentButton.scrollIntoViewIfNeeded();
                                            await parentButton.click({ force: true });
                                            log(`Sound added via search result plus button.`);
                                            soundAdded = true;

                                            // After sound is added, enter -50 in the PropSettingInput
                                            log(`Waiting for PropSettingInput to appear...`);
                                            await page.waitForTimeout(800);
                                            const propInput = await page.waitForSelector(
                                                'input.PropSettingInput__input, input[class*="PropSettingInput"]',
                                                { timeout: 3000, state: 'visible' }
                                            ).catch(() => null);
                                            if (propInput) {
                                                log(`Found PropSettingInput. Entering -50...`);
                                                await propInput.click({ clickCount: 3 });
                                                await propInput.fill('-50');
                                                await page.keyboard.press('Enter');
                                                log(`Entered -50 into PropSettingInput.`);
                                            } else {
                                                log(`PropSettingInput not found. Skipping.`);
                                            }
                                        } else {
                                            log('Plus button not found in first search result.');
                                        }
                                    }

                                    // Fallback: If sequence failed, try to find ANY visible plus-bold icon that is NOT in the sidebar
                                    if (!soundAdded) {
                                        log(`Item-specific search failed. Trying filtered plus icons...`);
                                        const allIcons = await page.$$('[data-icon="plus-bold"]');
                                        for (const icon of allIcons) {
                                            const inSidebar = await icon.evaluate(el => el.closest('[class*="Sidebar"]') || el.closest('[class*="sidebar"]'));
                                            if (!inSidebar && await icon.isVisible()) {
                                                const parentButton = await icon.evaluateHandle(el => el.closest('button') || el);
                                                await parentButton.scrollIntoViewIfNeeded();
                                                await parentButton.click({ force: true });
                                                log(`Sound added via filtered icon.`);
                                                soundAdded = true;
                                                break;
                                            }
                                        }
                                    }
                                } catch (e) {
                                    log(`Error in plus button selection: ${e.message}`);
                                }
                            }
                        }

                        await page.waitForTimeout(1000);

                        const saveBtn = 'button:has-text("Save"), .save-btn, button.jsx-2503522271.save-btn';
                        const sBtn = await page.waitForSelector(saveBtn, { timeout: 5000, state: 'visible' }).catch(() => null);
                        if (sBtn) {
                            await sBtn.click();
                            log(`Changes saved in editor.`);
                            await page.waitForSelector('button:has-text("Post")', { timeout: 10000, state: 'visible' });
                            await page.waitForTimeout(1000);
                        }
                    } else {
                        log(`Editor/Sounds button not found. Skipping editor steps.`);
                    }
                } catch (e) {
                    log(`Add sound task failed: ${e.message}`);
                    await page.screenshot({ path: path.join(__dirname, `debug_${profile.name}_sound_fail.png`) }).catch(() => null);
                }
            } else {
                log(`set_music tắt: bỏ qua Edit video và chọn nhạc.`);
            }
            // --- END ADD SOUND ---

            // --- TASK: Wait for video upload to complete ---
            try {
                log("Waiting for video upload to complete...");
                const cancelBtn = page.locator('button:has-text("Cancel")');
                await cancelBtn.waitFor({ state: 'detached', timeout: 20 * 60 * 1000 });
                log("Upload complete (Cancel button is gone). Waiting 5s for UI to settle...");
                await page.waitForTimeout(5000);
            } catch (uploadErr) {
                log(`Warning/Error waiting for upload completion: ${uploadErr.message}`);
            }

            // --- TASK: Content Check Lite ---
            let checkSuccess = true;
            if (profile.need_content_check !== 0) {
                try {
                    log(`Starting Content check lite validation...`);
                    // Wait for toggle/switch container to be attached
                    const headline = page.locator('.headline-wrapper', { hasText: 'Content check lite' });
                    await headline.waitFor({ timeout: 5000 }).catch(() => null);

                    if (await headline.count() > 0) {
                        const switchContent = headline.locator('.Switch__content');
                        if (await switchContent.count() > 0) {
                            const isChecked = await switchContent.getAttribute('data-state') === 'checked' || await switchContent.getAttribute('aria-checked') === 'true';
                            if (!isChecked) {
                                log("Content check lite is not enabled. Enabling it...");
                                await switchContent.click({ force: true });
                            } else {
                                log("Content check lite is already enabled.");
                            }

                            log("Waiting for Content check lite to complete...");
                            let checkStartTime = Date.now();
                            const maxCheckTime = 12 * 60 * 1000; // 12 minutes max
                            let toggledRetry = false;
                            checkSuccess = false;

                            while (Date.now() - checkStartTime < maxCheckTime) {
                                const status = await page.evaluate(() => {
                                    const successEl = document.querySelector('.status-result.status-success');
                                    if (successEl && successEl.getAttribute('data-show') === 'true') {
                                        return 'success';
                                    }
                                    const warnEl = document.querySelector('.status-result.status-warn');
                                    if (warnEl && warnEl.getAttribute('data-show') === 'true') {
                                        return 'warn';
                                    }
                                    const errorEl = document.querySelector('.status-result.status-error');
                                    if (errorEl && errorEl.getAttribute('data-show') === 'true') {
                                        return 'error';
                                    }
                                    const checkingEl = document.querySelector('.status-result.status-checking');
                                    if (checkingEl && checkingEl.getAttribute('data-show') === 'true') {
                                        return 'checking';
                                    }
                                    const readyEls = Array.from(document.querySelectorAll('.status-result.status-ready'));
                                    const visibleReady = readyEls.find(el => el.getAttribute('data-show') === 'true');
                                    if (visibleReady) {
                                        const text = visibleReady.innerText || "";
                                        if (text.includes("limit")) {
                                            return 'limit_reached';
                                        }
                                        if (text.includes("government") || text.includes("politician")) {
                                            return 'restricted';
                                        }
                                        return 'ready_initial';
                                    }
                                    return 'unknown';
                                });

                                log(`Content check status: ${status}`);

                                if (status === 'success' || status === 'limit_reached') {
                                    if (status === 'limit_reached') {
                                        log("Daily content check limit reached. Proceeding to post without safety check validation.");
                                    }
                                    checkSuccess = true;
                                    break;
                                } else if (status === 'checking' || status === 'unknown' || status === 'ready_initial') {
                                    // Stuck check retry logic: If waiting for 3 minutes and retry has not been done yet, click twice
                                    if (!toggledRetry && (Date.now() - checkStartTime > 3 * 60 * 1000)) {
                                        log("Stuck in checking for 3 minutes. Toggling Content check lite off and on again...");
                                        try {
                                            await switchContent.click({ force: true });
                                            await page.waitForTimeout(1000);
                                            await switchContent.click({ force: true });
                                            await page.waitForTimeout(2000);
                                            toggledRetry = true;
                                            checkStartTime = Date.now(); // Reset timer after toggling
                                        } catch (toggleErr) {
                                            log(`Failed to toggle retry switch: ${toggleErr.message}`);
                                        }
                                    }
                                    await page.waitForTimeout(5000);
                                } else {
                                    log(`Content check failed/restricted/warned/errored with status: ${status}`);
                                    break;
                                }
                            }
                        } else {
                            log("Warning: Content check switch content selector not found.");
                        }
                    } else {
                        log("Warning: Content check lite header not found on this page.");
                    }
                } catch (checkErr) {
                    log(`Error during Content check lite: ${checkErr.message}`);
                    checkSuccess = false;
                }
            } else {
                log("Content check lite is disabled for this profile. Skipping check.");
            }

            if (!checkSuccess) {
                log(`Content check failed. Skipping posting and deleting video file.`);
                try {
                    if (fs.existsSync(videoPath)) {
                        fs.unlinkSync(videoPath);
                        log(`Deleted ${videoFileName} due to failed content check.`);
                    }
                } catch (err) {
                    log(`ERROR deleting file: ${err.message}`);
                }

                // Discard the upload by closing the page and opening a new one
                log("Resetting page to discard current upload...");
                await page.close().catch(() => null);
                page = await browser.newPage();
                continue; // Skip rest of loop and process next video
            }
            // --- END TASK: Content Check Lite ---

            // --- TASK 3: Scheduled Publishing ---
            if (profile.auto_increment_schedule) {
                let scheduleFailed = false;
                const lastScheduledTimeBeforeVideo = lastScheduledTime;
                try {
                    log(`Auto-increment schedule: processing video ${i + 1}...`);
                    if (hasExistingSchedule) {
                        // ALL videos scheduled — existing scheduled batch detected on TikTok
                        // No immediate publish for any video
                        // 1. Click "Schedule" radio
                        const scheduleRadio = 'input[value="schedule"]';
                        const scheduleRadioInput = page.locator(scheduleRadio).first();
                        await scheduleRadioInput.waitFor({ timeout: 15000, state: 'attached' });
                        await scheduleRadioInput.check({ force: true }).catch(() => scheduleRadioInput.click({ force: true }));
                        log(`Selected "Schedule" option (existing batch).`);
                        await page.waitForTimeout(3000);

                        // 2. Resolve inputs
                        const scheduleInputs = await resolveScheduleInputs(page, log);

                        // 3. Increment from lastScheduledTime
                        const intervalMin = profile.schedule_interval || 5;
                        lastScheduledTime = computeAutoIncrementTime({ lastScheduledTime, intervalMinutes: intervalMin });
                        const dateValue = formatScheduleValue(lastScheduledTime, 'date', scheduleInputs.date || {});
                        const timeValue = formatScheduleValue(lastScheduledTime, 'time', scheduleInputs.time || {});

                        log(`Video ${i + 1}: Scheduling at ${dateValue} ${timeValue} (from existing batch).`);
                        await fillScheduleInput(page, scheduleInputs.date, dateValue, 'Date', log);
                        await fillScheduleInput(page, scheduleInputs.time, timeValue, 'Time', log);
                        await page.waitForTimeout(2000);
                        await verifyScheduleApplied(page, scheduleInputs, dateValue, timeValue, log);

                        await page.screenshot({ path: path.join(__dirname, `debug_${profile.name}_autoincrement_${i + 1}.png`) }).catch(() => null);

                    } else if (i === 0) {
                        log(`Video 1: Posting immediately (Public).`);
                        // Public is usually default, but we can ensure it if needed
                    } else {
                        // 1. Click "Schedule" radio
                        const scheduleRadio = 'input[value="schedule"]';
                        const scheduleRadioInput = page.locator(scheduleRadio).first();
                        await scheduleRadioInput.waitFor({ timeout: 15000, state: 'attached' });
                        await scheduleRadioInput.check({ force: true }).catch(() => scheduleRadioInput.click({ force: true }));
                        log(`Selected "Schedule" option.`);
                        await page.waitForTimeout(3000);

                        // 2. Resolve inputs
                        const scheduleInputs = await resolveScheduleInputs(page, log);

                        // Video 2+: Increment by intervalMinutes (5 or 10 mins)
                        const intervalMin = profile.schedule_interval || 5;
                        lastScheduledTime = computeAutoIncrementTime({ lastScheduledTime, intervalMinutes: intervalMin, now: new Date() });
                        const dateValue = formatScheduleValue(lastScheduledTime, 'date', scheduleInputs.date || {});
                        const timeValue = formatScheduleValue(lastScheduledTime, 'time', scheduleInputs.time || {});

                        log(`Video ${i + 1}: Setting incremented schedule: ${dateValue} ${timeValue}`);
                        await fillScheduleInput(page, scheduleInputs.date, dateValue, 'Date', log);
                        await fillScheduleInput(page, scheduleInputs.time, timeValue, 'Time', log);
                        await page.waitForTimeout(2000);
                        await verifyScheduleApplied(page, scheduleInputs, dateValue, timeValue, log);

                        await page.screenshot({ path: path.join(__dirname, `debug_${profile.name}_autoincrement_${i + 1}.png`) }).catch(() => null);
                    }
                } catch (e) {
                    log(`Auto-increment scheduling failed: ${e.message}`);
                    scheduleFailed = true;
                }

                // Never post a video whose schedule did not take: it would publish at
                // TikTok's default time and poison the base for later runs. Keep the
                // file for the next run and give the slot back.
                if (scheduleFailed) {
                    lastScheduledTime = lastScheduledTimeBeforeVideo;
                    log(`Skipping post for video ${i + 1} (schedule not applied). File kept; resetting page.`);
                    await page.close().catch(() => null);
                    page = await browser.newPage();
                    continue;
                }
            } else if (profile.is_scheduled && i >= 3) {
                try {
                    log(`Task 3: Scheduling video ${i + 1}...`);

                    // 1. Calculate schedule time
                    lastScheduledTime = computeNextScheduledTime({
                        index: i,
                        lastScheduledTime,
                        now: new Date()
                    });

                    if (lastScheduledTime) {
                        const dateStr = formatScheduleValue(lastScheduledTime, 'date');
                        const timeStr = formatScheduleValue(lastScheduledTime, 'time');
                        log(`Target schedule (Local): ${dateStr} ${timeStr}`);

                        // 2. Click "Schedule" radio
                        const scheduleRadio = 'input[value="schedule"]';
                        log(`Waiting for schedule radio: ${scheduleRadio}`);
                        const scheduleRadioInput = page.locator(scheduleRadio).first();
                        await scheduleRadioInput.waitFor({ timeout: 15000, state: 'attached' });
                        await scheduleRadioInput.scrollIntoViewIfNeeded().catch(() => null);
                        await scheduleRadioInput.check({ force: true }).catch(async () => {
                            await scheduleRadioInput.click({ force: true });
                        });

                        log(`Selected "Schedule" option.`);
                        await page.waitForTimeout(3000);

                        // 3. Resolve visible date/time inputs and fill them via Playwright
                        const scheduleInputs = await resolveScheduleInputs(page, log);
                        const resolvedDateValue = formatScheduleValue(lastScheduledTime, 'date', scheduleInputs.date || {});
                        const resolvedTimeValue = formatScheduleValue(lastScheduledTime, 'time', scheduleInputs.time || {});

                        await fillScheduleInput(page, scheduleInputs.date, resolvedDateValue, 'Date', log);
                        await fillScheduleInput(page, scheduleInputs.time, resolvedTimeValue, 'Time', log);

                        await page.waitForTimeout(3000); // Increased wait for UI to settle

                        // Verification screenshot
                        await page.screenshot({ path: path.join(__dirname, `debug_${profile.name}_scheduled_${i + 1}.png`) }).catch(() => null);
                    }
                } catch (e) {
                    log(`Scheduling task failed: ${e.message}`);
                }
            }
            // --- END TASK 3 ---

            log(`Starting Post click sequence...`);
            let clickedPost = false;
            let capturedVideoId = null;

            // Intercept TikTok API responses to capture the video ID
            const responseHandler = async (response) => {
                try {
                    const url = response.url();
                    const status = response.status();
                    if (status >= 200 && status < 300 &&
                        (url.includes('/publish') || url.includes('/create') || url.includes('/post') ||
                         url.includes('/upload') || url.includes('/item'))) {
                        const contentType = response.headers()['content-type'] || '';
                        if (contentType.includes('json')) {
                            const text = await response.text().catch(() => '');
                            if (text) {
                                // Search for video/item ID patterns in the response body
                                const idPatterns = [
                                    /"publish_id"\s*:\s*"(\d+)"/,
                                    /"video_id"\s*:\s*"(\d+)"/,
                                    /"item_id"\s*:\s*"(\d+)"/,
                                    /"aweme_id"\s*:\s*"(\d+)"/,
                                    /"id"\s*:\s*"(\d{15,})"/,
                                ];
                                for (const pattern of idPatterns) {
                                    const match = text.match(pattern);
                                    if (match && match[1]) {
                                        capturedVideoId = match[1];
                                        log(`Captured video ID from API: ${capturedVideoId} (via ${url.split('?')[0]})`);
                                        break;
                                    }
                                }
                            }
                        }
                    }
                } catch (e) { /* silently ignore */ }
            };
            page.on('response', responseHandler);

            for (let clickAttempt = 0; clickAttempt < 10; clickAttempt++) {
                await dismissPopups(page);

                const postSelectors = [
                    'button.common-button-post-video',
                    '[data-e2e="post_video_button"]',
                    'button:has-text("Post"):not(:has-text("draft"))',
                ];

                let targetBtn = null;
                for (const sel of postSelectors) {
                    const btn = await page.$(sel);
                    if (btn && await btn.isVisible() && !await btn.isDisabled()) {
                        targetBtn = btn;
                        break;
                    }
                }

                if (targetBtn) {
                    log(`Clicking Post button (Attempt ${clickAttempt + 1})...`);
                    try {
                        // Strategy A: Real browser click
                        await targetBtn.click({ force: true, timeout: 5000 });
                    } catch (e) {
                        // Strategy B: Evaluate click fallback
                        await targetBtn.evaluate(node => node.click()).catch(() => null);
                    }
                    await dismissPopups(page);
                }

                // Success detection polling (Wait up to 15s per attempt)
                for (let poll = 0; poll < 3; poll++) {
                    await page.waitForTimeout(5000);

                    const postBtnGone = !await page.$('button:has-text("Post")');
                    const successMsg = await page.$('text="Uploaded", text="Success", text="View video", text="Manage your posts", text="Share video"');
                    const redirected = !page.url().includes('upload') || page.url().includes('manage') || page.url().includes('content');

                    if (postBtnGone || successMsg || redirected) {
                        log(`Post confirmed! (btnGone: ${postBtnGone}, msg: ${!!successMsg}, redirected: ${redirected})`);
                        clickedPost = true;
                        break;
                    }

                    // Check if button text changed to "Posting..."
                    const btnText = await targetBtn?.innerText().catch(() => "");
                    if (btnText?.includes("Posting")) {
                        log("Status: Posting in progress...");
                    }

                    await dismissPopups(page);
                }

                if (clickedPost) break;
            }

            // Remove the response listener
            page.removeListener('response', responseHandler);

            if (clickedPost) {
                log(`Finalizing upload for ${videoFileName}...`);
                let videoLink = null;

                // Build the video link from the captured video ID
                if (capturedVideoId) {
                    videoLink = `https://www.tiktok.com/@${profile.name}/video/${capturedVideoId}`;
                    log(`Built video link from captured ID: ${videoLink}`);
                } else {
                    // Fallback: try to find a video ID from the current page URL
                    try {
                        const currentUrl = page.url();
                        const urlMatch = currentUrl.match(/\/video\/(\d+)/);
                        if (urlMatch) {
                            videoLink = `https://www.tiktok.com/@${profile.name}/video/${urlMatch[1]}`;
                            log(`Built video link from current URL: ${videoLink}`);
                        } else {
                            log(`No video ID captured from API or URL.`);
                        }
                    } catch (e) {
                        log(`Error checking URL for video ID: ${e.message}`);
                    }
                }

                try {
                    if (fs.existsSync(videoPath)) {
                        fs.unlinkSync(videoPath);
                        log(`SUCCESS: Deleted ${videoFileName} after upload.`);
                    }
                    uploadedCount++;
                } catch (err) {
                    log(`ERROR deleting file: ${err.message}`);
                }

                try {
                    let message = `🎉 <b>Upload TikTok thành công!</b>\n` +
                                  `👤 <b>Profile:</b> <code>${profile.name}</code>\n` +
                                  `📹 <b>Video:</b> <code>${videoFileName}</code>\n` +
                                  `📅 <b>Thời gian:</b> <code>${new Date().toLocaleString('vi-VN')}</code>`;
                    if (videoLink) {
                        message += `\n🔗 <b>Link video:</b> <a href="${videoLink}">${videoLink}</a>`;
                    }
                    await sendTelegramNotification(message);
                } catch (telegramErr) {
                    log(`ERROR sending Telegram notification: ${telegramErr.message}`);
                }

                // Wait before next loop iteration to let things settle
                if (i < videos.length - 1) {
                    log(`Preparing for next video...`);
                    await page.waitForTimeout(5000);
                }
            }
        }
        return uploadedCount;
    } catch (error) {
        fs.appendFileSync(path.join(__dirname, 'automation.log'), `[${new Date().toISOString()}] CRITICAL ERROR: ${error.message}\n${error.stack}\n`);
        throw error;
    } finally {
        log(`Automation session ended.`);
        await browser.close().catch(() => null);
    }
}

// =============================================
// AUTO ENGAGE FEATURE
// =============================================

// Comment templates để khen video (mix Anh-Việt tự nhiên)
const ENGAGE_COMMENTS = [
    '🔥🔥🔥',
    'This is so good!',
    'Love this content! 💯',
    'Amazing! Keep it up! 👏',
    'Bro really said no days off 💪',
    'This made my day fr fr',
    'Goated content right here 🐐',
    'W video no cap',
    'You never miss 🎯',
    'So underrated omg',
    'POV: quality content',
    'Nailed it! 🙌',
    'Literally obsessed with this 😍',
    'Bro ate that up 🔥',
    'Not me watching this 10 times',
    'Câu này hay quá 🤩',
    'Video hay vl 😭❤️',
    'Content creator xịn sò 👑',
    'Ủa hay v trời 🔥',
    'Xem đi xem lại không chán',
];

function randomInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randomItem(arr) {
    return arr[Math.floor(Math.random() * arr.length)];
}

// POST /api/engage — Bắt đầu auto engage session
app.post('/api/engage', async (req, res) => {
    const { profileId } = req.body;
    if (!profileId) return res.status(400).json({ error: 'profileId is required' });

    const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
    if (!profile) return res.status(404).json({ error: 'Profile not found' });

    if (runningProfiles.has(profileId) || processingProfiles.has(profileId)) {
        return res.status(400).json({ error: 'Profile is currently running upload automation or processing a video' });
    }
    if (engagingProfiles.has(profileId)) {
        return res.status(400).json({ error: 'Profile is already engaging' });
    }

    // Start engage session in background
    runEngageSession(profile).catch(err =>
        console.error(`[${profile.name}] Engage session error:`, err)
    );

    res.json({ status: 'started', profile: profile.name });
});

// POST /api/engage/stop — Dừng auto engage session
app.post('/api/engage/stop', async (req, res) => {
    const { profileId } = req.body;
    if (!profileId) return res.status(400).json({ error: 'profileId is required' });

    const session = engagingProfiles.get(profileId);
    if (!session) {
        return res.status(400).json({ error: 'Profile is not currently engaging' });
    }

    // Signal stop
    session.stop = true;
    res.json({ status: 'stopping', message: 'Engage session will stop shortly' });
});

// GET /api/engage/status/:profileId — Kiểm tra trạng thái engage
app.get('/api/engage/status/:profileId', (req, res) => {
    const profileId = req.params.profileId;
    const session = engagingProfiles.get(profileId);
    res.json({
        engaging: !!session,
        stats: session ? session.stats : null
    });
});

// =============================================
// LOGIN TIKTOK FEATURE
// =============================================

// POST /api/login-tiktok — Start TikTok login session
app.post('/api/login-tiktok', async (req, res) => {
    const { profileId } = req.body;
    if (!profileId) return res.status(400).json({ error: 'profileId is required' });

    const profile = db.prepare('SELECT * FROM profiles WHERE id = ?').get(profileId);
    if (!profile) return res.status(404).json({ error: 'Profile not found' });

    if (runningProfiles.has(profileId) || processingProfiles.has(profileId)) {
        return res.status(400).json({ error: 'Profile is currently running upload automation or processing a video' });
    }
    if (engagingProfiles.has(profileId)) {
        return res.status(400).json({ error: 'Profile is currently engaging' });
    }
    if (loggingInProfiles.has(profileId)) {
        return res.status(400).json({ error: 'Profile is already in login process' });
    }
    if (!profile.cookies && (!profile.email || !profile.pass)) {
        return res.status(400).json({ error: 'Profile has no cookies or email/password. Import CSV first.' });
    }

    // Start login session in background
    runTikTokLogin(profile).catch(err =>
        console.error(`[${profile.name}] Login session error:`, err)
    );

    res.json({ status: 'started', profile: profile.name });
});

// POST /api/login-tiktok/stop — Stop login session
app.post('/api/login-tiktok/stop', async (req, res) => {
    const { profileId } = req.body;
    if (!profileId) return res.status(400).json({ error: 'profileId is required' });

    const session = loggingInProfiles.get(profileId);
    if (!session) {
        return res.status(400).json({ error: 'Profile is not in login process' });
    }

    session.stop = true;
    res.json({ status: 'stopping', message: 'Login session will stop shortly' });
});

// GET /api/login-tiktok/status/:profileId — Get login session status
app.get('/api/login-tiktok/status/:profileId', (req, res) => {
    const profileId = req.params.profileId;
    const session = loggingInProfiles.get(profileId);
    res.json({
        loggingIn: !!session,
        stats: session ? session.stats : null
    });
});

// Every filesystem call here is async on purpose. The scan and the copies run against
// whatever drive the user points at, and a drive that answers slowly (or not at all)
// used to block Node's event loop, which froze the whole backend — no logs, no HTTP
// response, nothing but the three warnings already printed. Async work happens on the
// threadpool, so the server stays alive and can report what went wrong.
app.post('/api/distribution/distribute', async (req, res) => {
    const fsp = fs.promises;
    // A sick folder can leave a filesystem call unanswered forever. Cap each one so a
    // single bad folder costs seconds instead of the whole run.
    const SCAN_TIMEOUT_MS = Number(process.env.DISTRIBUTION_SCAN_TIMEOUT_MS) || 20000;
    const MAX_SCAN_DEPTH = Number(process.env.DISTRIBUTION_MAX_DEPTH) || 12;
    const withTimeout = (promise, ms, label) => {
        let timer;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(
                () => reject(Object.assign(new Error(`${label}: quá ${ms}ms không phản hồi`), { code: 'ETIMEDOUT' })),
                ms
            );
        });
        // clearTimeout in finally is what keeps the pending timer from holding the
        // process open; unref() must not be used here or the timeout never fires when
        // the stalled filesystem call is the only thing left.
        return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
    };
    const exists = async (p) => {
        try {
            await fsp.access(p);
            return true;
        } catch {
            return false;
        }
    };

    try {
        const { groupId, videosPerProfile } = req.body;
        const deleteSource = req.body.deleteSource === true; // default: copy, keep originals
        let { sourceFolder } = req.body;

        // Validate inputs
        if (!sourceFolder || typeof sourceFolder !== 'string') {
            return res.status(400).json({ error: 'Folder Nguồn không được để trống' });
        }
        // Normalize: trim, strip surrounding quotes (Windows "Copy as path"), resolve to absolute
        sourceFolder = sourceFolder.trim().replace(/^["']+|["']+$/g, '').trim();
        if (!sourceFolder) {
            return res.status(400).json({ error: 'Folder Nguồn không được để trống' });
        }
        sourceFolder = path.resolve(sourceFolder);
        if (!videosPerProfile || !Number.isInteger(videosPerProfile) || videosPerProfile < 1) {
            return res.status(400).json({ error: 'Số lượng video mỗi profile phải >= 1' });
        }

        // Check the source folder exists and answers
        let sourceStat;
        try {
            sourceStat = await withTimeout(fsp.stat(sourceFolder), SCAN_TIMEOUT_MS, sourceFolder);
        } catch (statErr) {
            return res.status(400).json({
                error: statErr.code === 'ENOENT'
                    ? 'Thư mục nguồn không tồn tại'
                    : `Không đọc được thư mục nguồn: ${sourceFolder} (${statErr.code || 'UNKNOWN'})`
            });
        }
        if (!sourceStat.isDirectory()) {
            return res.status(400).json({ error: 'Đường dẫn nguồn không phải là thư mục' });
        }

        // Get target profiles based on groupId
        let targetProfiles = [];
        if (!groupId || groupId === 'all') {
            targetProfiles = db.prepare(`
                SELECT id AS profile_id, name AS profile_name, video_folder
                FROM profiles
                ORDER BY name ASC
            `).all();
        } else if (groupId === 'ungrouped') {
            targetProfiles = db.prepare(`
                SELECT id AS profile_id, name AS profile_name, video_folder
                FROM profiles
                WHERE group_id IS NULL OR group_id = ''
                ORDER BY name ASC
            `).all();
        } else {
            targetProfiles = db.prepare(`
                SELECT id AS profile_id, name AS profile_name, video_folder
                FROM profiles
                WHERE group_id = ?
                ORDER BY name ASC
            `).all(groupId);
        }

        if (targetProfiles.length === 0) {
            return res.status(400).json({ error: 'Không có profile nào trong nhóm đã chọn' });
        }

        // Scan source folder (and all subfolders) for video files
        const VIDEO_EXTENSIONS = ['.mp4', '.mov', '.avi', '.mkv', '.webm'];
        const normDir = (p) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
        // Don't pick up videos already sitting in a target profile's folder
        const excludedDirs = new Set(targetProfiles.map(p =>
            normDir(p.video_folder || path.join(UPLOADS_DIR, p.profile_name))
        ));
        const videoFiles = [];
        // Folders we could not enumerate, videos we could not place, and profiles whose
        // destination folder is unusable. All three end up as unexplained "missing"
        // videos unless they are reported back to the caller.
        const unreadableFolders = [];
        const failedVideos = [];
        const failedProfiles = [];
        // Enumerate with opendir, which on Windows goes through FindFirstFile.
        const openDirEntries = async (dir) => {
            const entries = [];
            const handle = await fsp.opendir(dir);
            try {
                for await (const entry of handle) entries.push(entry);
            } finally {
                await handle.close().catch(() => { }); // the iterator may have closed it already
            }
            return entries;
        };
        // readdir enumerates with NtQueryDirectoryFile on Windows, and some storage
        // drivers and filesystem filters fail that call with a status Node cannot
        // translate ("UNKNOWN: unknown error, scandir"). Retry the same folder through
        // opendir before writing it off: it often still lists the files.
        const readFolder = async (dir) => {
            try {
                return await withTimeout(fsp.readdir(dir, { withFileTypes: true }), SCAN_TIMEOUT_MS, dir);
            } catch (readErr) {
                if (readErr.code === 'ETIMEDOUT') throw readErr; // a stalled drive won't answer opendir either
                let entries;
                try {
                    entries = await withTimeout(openDirEntries(dir), SCAN_TIMEOUT_MS, dir);
                } catch {
                    throw readErr; // the fallback adds nothing; report the original failure
                }
                console.warn(`[Distribution] ${dir}: readdir lỗi (${readErr.code}), đọc lại bằng opendir được ${entries.length} mục`);
                return entries;
            }
        };

        // Breadth-first and iterative, with a depth cap: a folder tree that turns out to
        // be far deeper than expected is bounded instead of running until it looks hung.
        const scanStart = Date.now();
        let foldersScanned = 0;
        const queue = [{ dir: sourceFolder, depth: 0 }];
        while (queue.length > 0) {
            const { dir, depth } = queue.shift();
            let entries;
            try {
                entries = await readFolder(dir);
            } catch (scanErr) {
                unreadableFolders.push({ folder: dir, code: scanErr.code || 'UNKNOWN', message: scanErr.message });
                console.warn(`[Distribution] Cannot read ${dir}: ${scanErr.message} — bỏ qua folder này, tiếp tục các folder khác`);
                continue;
            }
            foldersScanned++;
            for (const entry of entries) {
                const fullPath = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    if (entry.name.startsWith('.') || excludedDirs.has(normDir(fullPath))) continue;
                    if (depth >= MAX_SCAN_DEPTH) {
                        console.warn(`[Distribution] Dừng ở độ sâu ${MAX_SCAN_DEPTH}, không quét tiếp: ${fullPath}`);
                        continue;
                    }
                    queue.push({ dir: fullPath, depth: depth + 1 });
                } else if (entry.isFile() && VIDEO_EXTENSIONS.includes(path.extname(entry.name).toLowerCase())) {
                    videoFiles.push({ name: entry.name, fullPath });
                }
            }
            if (foldersScanned % 50 === 0) {
                console.log(`[Distribution] đã quét ${foldersScanned} folder, ${videoFiles.length} video, còn ${queue.length} folder chờ`);
            }
        }
        console.log(`[Distribution] quét xong: ${foldersScanned} folder, ${videoFiles.length} video, ${unreadableFolders.length} folder lỗi, ${((Date.now() - scanStart) / 1000).toFixed(1)}s`);

        // Move a file, falling back to copy+delete when source and destination are on
        // different drives (rename throws EXDEV across devices on Windows).
        const moveFile = async (src, dest) => {
            if (!deleteSource) {
                await fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
                return;
            }
            try {
                await fsp.rename(src, dest);
            } catch (err) {
                if (err.code !== 'EXDEV' && err.code !== 'EPERM') throw err;
                await fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
                try {
                    await fsp.unlink(src);
                } catch (unlinkErr) {
                    await fsp.unlink(dest); // roll back so the video isn't duplicated
                    throw unlinkErr;
                }
            }
        };
        // Videos from different subfolders can share a name: never overwrite at the destination
        const uniqueDest = async (destDir, fileName) => {
            const ext = path.extname(fileName);
            const base = path.basename(fileName, ext);
            let candidate = path.join(destDir, fileName);
            for (let n = 1; await exists(candidate); n++) {
                candidate = path.join(destDir, `${base}_${n}${ext}`);
            }
            return candidate;
        };

        if (videoFiles.length === 0) {
            // Say so when nothing was found because a folder could not be read, rather
            // than reporting an empty folder the user can see is not empty.
            const because = unreadableFolders.length > 0
                ? ` Đọc không được ${unreadableFolders.length} folder, ví dụ: ${unreadableFolders[0].folder} (${unreadableFolders[0].code}).`
                : '';
            return res.status(400).json({
                error: `Không tìm thấy file video nào trong folder nguồn (kể cả folder con): ${sourceFolder}.${because}`,
                unreadableFolders
            });
        }

        const totalExpected = targetProfiles.length * videosPerProfile;

        // Initialize profile counters
        const profileCounts = targetProfiles.map(p => ({
            ...p,
            count: 0,
            target: videosPerProfile
        }));

        let totalDistributed = 0;
        let videoIndex = 0;

        // Shuffle videoFiles to distribute randomly instead of sequentially
        for (let i = videoFiles.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [videoFiles[i], videoFiles[j]] = [videoFiles[j], videoFiles[i]];
        }

        // Round-robin distribution
        const copyStart = Date.now();
        while (videoIndex < videoFiles.length) {
            let assigned = false;
            for (const pc of profileCounts) {
                if (pc.count >= pc.target || pc.broken) continue;
                if (videoIndex >= videoFiles.length) break;

                const video = videoFiles[videoIndex];
                const destDir = pc.video_folder || path.join(UPLOADS_DIR, pc.profile_name);
                // A destination we cannot create or inspect (bad path, drive not mounted,
                // folder unreadable) used to throw out of the loop and abort the whole run
                // halfway. Drop just this profile and let the others keep receiving videos.
                let destFile;
                try {
                    await fsp.mkdir(destDir, { recursive: true });
                    destFile = await uniqueDest(destDir, video.name);
                } catch (destErr) {
                    pc.broken = true;
                    failedProfiles.push({ profileName: pc.profile_name, folder: destDir, code: destErr.code || 'UNKNOWN', message: destErr.message });
                    console.error(`[Distribution] Bỏ qua profile ${pc.profile_name}: không dùng được folder ${destDir}: ${destErr.message}`);
                    continue;
                }

                // Logged before the copy, not after: if a copy stalls on a failing drive,
                // this line is what tells us which file it stalled on.
                console.log(`[Distribution] ${pc.profile_name} <- ${video.name}`);
                try {
                    await moveFile(video.fullPath, destFile);
                    pc.count++;
                    totalDistributed++;
                    videoIndex++;
                    assigned = true;
                } catch (moveErr) {
                    failedVideos.push({ video: video.fullPath, code: moveErr.code || 'UNKNOWN', message: moveErr.message });
                    console.error(`[Distribution] Failed to move ${video.name} to ${destFile}:`, moveErr.message);
                    videoIndex++; // Skip this file
                    assigned = true;
                }
            }
            if (!assigned) break; // All profiles have reached their target, or can't take any
        }

        const missing = totalExpected - totalDistributed;
        console.log(`[Distribution] xong: ${totalDistributed}/${totalExpected} video, ${failedProfiles.length} profile lỗi, ${failedVideos.length} video lỗi, ${((Date.now() - copyStart) / 1000).toFixed(1)}s`);

        res.json({
            profiles: profileCounts.map(p => ({
                profileId: p.profile_id,
                profileName: p.profile_name,
                count: p.count,
                folder: p.video_folder || path.join(UPLOADS_DIR, p.profile_name)
            })),
            totalDistributed,
            totalExpected,
            missing,
            deletedSource: deleteSource,
            unreadableFolders,
            failedVideos,
            failedProfiles
        });
    } catch (err) {
        res.status(err.status || 400).json({ error: err.message });
    }
});

async function runEngageSession(profile) {
    const profileId = profile.id;
    const userDataDir = path.join(PROFILES_DIR, profile.name);

    const log = (msg) => {
        const entry = `[${new Date().toISOString()}] [${profile.name}][ENGAGE] ${msg}\n`;
        console.log(entry.trim());
        try {
            fs.appendFileSync(path.join(__dirname, 'automation.log'), entry);
        } catch (e) { }
    };

    const browserOptions = buildBrowserLaunchOptions(profile, { parseProxy, log });

    const browser = await launchProfileBrowser(userDataDir, profile, browserOptions);
    await applyProfileFingerprint(browser, profile);
    await injectProfileCookies(browser, profile);

    const session = { browser, stop: false, stats: { videosWatched: 0, likes: 0, comments: 0, channelVisits: 0 } };
    engagingProfiles.set(profileId, session);
    db.prepare("UPDATE profiles SET status = ? WHERE id = ?").run('engaging', profileId);

    log('Engage session started');

    try {
        const page = await browser.newPage();

        // Điều hướng đến trang For You
        await page.goto('https://www.tiktok.com/foryou', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => null);
        await page.waitForTimeout(3000);

        // Dismiss any initial popups/login prompts
        await engageDismissPopups(page, log);

        let videosSinceLastChannelVisit = 0;
        let nextChannelVisitAt = randomInt(10, 15);

        while (!session.stop) {
            try {
                // === BƯỚC 1: Xem video hiện tại ===
                const watchTime = randomInt(10000, 30000); // 10–30 giây (ms)
                log(`Watching video for ${(watchTime / 1000).toFixed(1)}s...`);

                // Chia watch time thành nhiều đoạn nhỏ để check stop signal
                const checkInterval = 2000;
                let elapsed = 0;
                while (elapsed < watchTime && !session.stop) {
                    await page.waitForTimeout(Math.min(checkInterval, watchTime - elapsed));
                    elapsed += checkInterval;
                }

                if (session.stop) break;

                session.stats.videosWatched++;
                videosSinceLastChannelVisit++;

                // === BƯỚC 2: Like (xác suất ~15%) ===
                if (Math.random() < 0.15) {
                    try {
                        await engageLike(page, log);
                        session.stats.likes++;
                    } catch (e) {
                        log(`Like failed: ${e.message}`);
                    }
                    await page.waitForTimeout(randomInt(800, 1500));
                }

                // === BƯỚC 3: Comment (xác suất ~5%) ===
                if (!session.stop && Math.random() < 0.05) {
                    try {
                        await engageComment(page, log);
                        session.stats.comments++;
                    } catch (e) {
                        log(`Comment failed: ${e.message}`);
                    }
                    await page.waitForTimeout(randomInt(1000, 2000));
                }

                if (session.stop) break;

                // === BƯỚC 4: Visit channel sau mỗi 10–15 video ===
                if (videosSinceLastChannelVisit >= nextChannelVisitAt) {
                    try {
                        log(`Visiting creator channel (after ${videosSinceLastChannelVisit} videos)...`);
                        const visited = await engageVisitChannel(page, session, log);
                        if (visited) {
                            session.stats.channelVisits++;
                        }
                    } catch (e) {
                        log(`Channel visit failed: ${e.message}`);
                    }

                    // Reset counter
                    videosSinceLastChannelVisit = 0;
                    nextChannelVisitAt = randomInt(10, 15);

                    if (session.stop) break;

                    // Quay lại trang chủ
                    log('Returning to For You page...');
                    await page.goto('https://www.tiktok.com/foryou', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => null);
                    await page.waitForTimeout(randomInt(2000, 4000));
                    await engageDismissPopups(page, log);
                } else {
                    // === BƯỚC 5: Scroll xuống video tiếp theo ===
                    if (!session.stop) {
                        await engageScrollToNext(page, log);
                        await page.waitForTimeout(randomInt(1000, 2000));
                    }
                }

                log(`Stats: watched=${session.stats.videosWatched}, likes=${session.stats.likes}, comments=${session.stats.comments}, channels=${session.stats.channelVisits}`);

            } catch (loopErr) {
                log(`Loop error (continuing): ${loopErr.message}`);
                await page.waitForTimeout(3000);
                // Cố gắng quay về For You nếu bị lạc
                await page.goto('https://www.tiktok.com/foryou', { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => null);
                await page.waitForTimeout(2000);
            }
        }

        log(`Engage session stopped. Final stats: ${JSON.stringify(session.stats)}`);

    } catch (err) {
        log(`Session critical error: ${err.message}`);
    } finally {
        engagingProfiles.delete(profileId);
        await browser.close().catch(() => null);
        db.prepare("UPDATE profiles SET status = 'idle' WHERE id = ?").run(profileId);
        log('Engage session ended, browser closed.');
    }
}

// Like video hiện tại
async function engageLike(page, log) {
    const likeSelectors = [
        '[data-e2e="like-icon"]',
        'button[aria-label*="like" i]:not([aria-label*="comment" i])',
        '[class*="LikeIcon"]',
        'span[class*="like"] svg',
    ];

    for (const sel of likeSelectors) {
        try {
            const el = await page.$(sel);
            if (el && await el.isVisible()) {
                // Kiểm tra xem đã like chưa (tránh unlike)
                const isLiked = await el.evaluate(node => {
                    const btn = node.closest('button') || node;
                    return btn.getAttribute('aria-pressed') === 'true'
                        || btn.classList.toString().includes('active')
                        || btn.classList.toString().includes('liked');
                }).catch(() => false);

                if (!isLiked) {
                    await el.click({ force: true });
                    log(`Liked video via ${sel}`);
                    return true;
                } else {
                    log(`Video already liked, skipping`);
                    return false;
                }
            }
        } catch (e) { }
    }
    log(`Like button not found`);
    return false;
}

// Comment vào video hiện tại
async function engageComment(page, log) {
    const comment = randomItem(ENGAGE_COMMENTS);

    // Mở comment box
    const commentBtnSelectors = [
        '[data-e2e="comment-icon"]',
        'button[aria-label*="comment" i]',
        '[class*="CommentIcon"]',
    ];

    let opened = false;
    for (const sel of commentBtnSelectors) {
        try {
            const el = await page.$(sel);
            if (el && await el.isVisible()) {
                await el.click({ force: true });
                opened = true;
                log(`Opened comment box via ${sel}`);
                break;
            }
        } catch (e) { }
    }

    if (!opened) {
        log('Could not open comment box');
        return false;
    }

    await page.waitForTimeout(1500);

    // Tìm input box comment
    const inputSelectors = [
        '[data-e2e="comment-input"]',
        'div[contenteditable="true"][placeholder*="comment" i]',
        'div[contenteditable="true"]',
        'textarea[placeholder*="comment" i]',
    ];

    for (const sel of inputSelectors) {
        try {
            const input = await page.waitForSelector(sel, { timeout: 5000, state: 'visible' }).catch(() => null);
            if (input) {
                await input.click();
                await page.waitForTimeout(500);
                await page.keyboard.type(comment, { delay: randomInt(50, 120) });
                await page.waitForTimeout(randomInt(500, 1000));

                // Submit comment
                await page.keyboard.press('Enter');
                log(`Commented: "${comment}"`);
                await page.waitForTimeout(1000);

                // Đóng comment panel bằng ESC hoặc click ngoài
                await page.keyboard.press('Escape');
                return true;
            }
        } catch (e) { }
    }

    log('Comment input not found, pressing Escape to close');
    await page.keyboard.press('Escape');
    return false;
}

// Visit kênh của creator video hiện tại, xem 1–3 video rồi quay về
async function engageVisitChannel(page, session, log) {
    // Click vào tên/avatar creator
    const creatorSelectors = [
        '[data-e2e="video-author-uniqueid"]',
        'a[href*="/@"]',
        '[class*="AuthorTitle"] a',
        '[class*="author-uniqueId"] a',
        'h3[class*="AuthorUniqueId"] a',
    ];

    let channelUrl = null;
    for (const sel of creatorSelectors) {
        try {
            const el = await page.$(sel);
            if (el && await el.isVisible()) {
                const href = await el.getAttribute('href').catch(() => null);
                if (href && href.includes('/@')) {
                    channelUrl = href.startsWith('http') ? href : `https://www.tiktok.com${href}`;
                    log(`Found creator link: ${channelUrl}`);
                    break;
                }
            }
        } catch (e) { }
    }

    if (!channelUrl) {
        log('Creator link not found, skipping channel visit');
        return false;
    }

    // Điều hướng đến kênh
    await page.goto(channelUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => null);
    await page.waitForTimeout(randomInt(2000, 3500));
    await engageDismissPopups(page, log);

    if (session.stop) return true;

    // Tìm danh sách video trên kênh và click vào 1–3 video ngẫu nhiên
    const numVideosToWatch = randomInt(1, 3);
    log(`Will watch ${numVideosToWatch} video(s) on this channel`);

    const videoLinkSelectors = [
        '[data-e2e="user-post-item"] a',
        'div[class*="DivWrapper"] a[href*="/video/"]',
        'a[href*="/video/"]',
    ];

    let videoLinks = [];
    for (const sel of videoLinkSelectors) {
        try {
            const els = await page.$$(sel);
            if (els.length > 0) {
                // Lấy href của từng video
                const hrefs = [];
                for (const el of els.slice(0, 12)) {
                    const href = await el.getAttribute('href').catch(() => null);
                    if (href && href.includes('/video/')) {
                        const fullUrl = href.startsWith('http') ? href : `https://www.tiktok.com${href}`;
                        if (!hrefs.includes(fullUrl)) hrefs.push(fullUrl);
                    }
                }
                if (hrefs.length > 0) {
                    videoLinks = hrefs;
                    break;
                }
            }
        } catch (e) { }
    }

    if (videoLinks.length === 0) {
        log('No video links found on channel, returning');
        return true;
    }

    // Chọn ngẫu nhiên các video để xem
    const shuffled = videoLinks.sort(() => Math.random() - 0.5);
    const toWatch = shuffled.slice(0, Math.min(numVideosToWatch, shuffled.length));

    for (const videoUrl of toWatch) {
        if (session.stop) break;

        try {
            log(`Watching channel video: ${videoUrl}`);
            await page.goto(videoUrl, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => null);
            await page.waitForTimeout(randomInt(2000, 3000));
            await engageDismissPopups(page, log);

            // Xem video 10–25 giây
            const watchTime = randomInt(10000, 25000);
            log(`Watching for ${(watchTime / 1000).toFixed(1)}s...`);

            let elapsed = 0;
            const checkInterval = 2000;
            while (elapsed < watchTime && !session.stop) {
                await page.waitForTimeout(Math.min(checkInterval, watchTime - elapsed));
                elapsed += checkInterval;
            }

            session.stats.videosWatched++;

            // Like với xác suất 20% (cao hơn khi đang trong kênh)
            if (!session.stop && Math.random() < 0.20) {
                try {
                    await engageLike(page, log);
                    session.stats.likes++;
                } catch (e) { }
            }

        } catch (e) {
            log(`Error watching channel video: ${e.message}`);
        }

        await page.waitForTimeout(randomInt(1000, 2000));
    }

    return true;
}

// Scroll xuống video tiếp theo trên For You page
async function engageScrollToNext(page, log) {
    try {
        // Phương án 1: Nhấn phím mũi tên xuống
        await page.keyboard.press('ArrowDown');
        log('Scrolled to next video (ArrowDown)');
        return;
    } catch (e) { }

    try {
        // Phương án 2: Scroll chuột
        await page.mouse.wheel(0, 800);
        log('Scrolled to next video (wheel)');
    } catch (e) {
        log(`Scroll failed: ${e.message}`);
    }
}

// Dismiss popup nhẹ nhàng (phiên bản cho engage — không dùng lại dismissPopups upload)
async function engageDismissPopups(page, log) {
    const dismissSelectors = [
        'button:has-text("Log in later")',
        'button:has-text("Not now")',
        'button:has-text("Skip")',
        'button:has-text("Got it")',
        'button:has-text("Allow")',
        '[aria-label="Close"]',
        'button[class*="close" i]',
    ];
    for (const sel of dismissSelectors) {
        try {
            const el = await page.$(sel);
            if (el && await el.isVisible()) {
                await el.click();
                log(`Dismissed popup: ${sel}`);
                await page.waitForTimeout(500);
            }
        } catch (e) { }
    }
}

// =============================================
// END AUTO ENGAGE FEATURE
// =============================================

// =============================================
// LOGIN TIKTOK SESSION
// =============================================

async function retrieveVerificationCode(browser, profile, log, triedCodes = new Set()) {
    const emailPage = await browser.newPage();
    try {
        // Navigate to Outlook Web Access — will redirect to Microsoft login if needed
        await emailPage.goto('https://outlook.office.com/mail/', {
            waitUntil: 'domcontentloaded',
            timeout: 30000
        });
        await emailPage.waitForTimeout(5000);

        const currentUrl = emailPage.url();
        log(`Hotmail tab URL: ${currentUrl}`);

        // Check if already logged into Hotmail
        const isLoggedIn = await emailPage.evaluate(() => {
            const body = (document.body.innerText || '');
            return body.includes('Inbox') || body.includes('Hộp thư đến')
                || !!document.querySelector('[aria-label="Inbox"], [title="Inbox"], [data-app-section="MailModule"]');
        }).catch(() => false);

        if (!isLoggedIn) {
            log('Hotmail not logged in. Signing in...');

            // Find email input
            const emailSelectors = [
                'input[type="email"]',
                'input[name="loginfmt"]',
                'input[placeholder*="email" i]',
                'input[placeholder*="Email"]',
                'input#i0116',
            ];

            let emailField = null;
            for (const sel of emailSelectors) {
                emailField = await emailPage.waitForSelector(sel, { timeout: 8000, state: 'visible' }).catch(() => null);
                if (emailField) break;
            }

            if (!emailField) {
                const allInputs = await emailPage.$$('input:visible');
                for (const input of allInputs) {
                    const type = await input.getAttribute('type').catch(() => 'text');
                    if (type !== 'password' && type !== 'hidden' && type !== 'submit' && type !== 'checkbox') {
                        emailField = input;
                        break;
                    }
                }
            }

            if (!emailField) throw new Error('Could not find Hotmail email input');
            await emailField.click();
            await emailField.fill(profile.email);
            log('Hotmail: email entered');

            // Click Next
            await emailPage.waitForTimeout(500);
            const nextBtn = await emailPage.waitForSelector(
                'input[type="submit"], button[type="submit"], #idSIButton9',
                { timeout: 5000 }
            ).catch(() => null);
            if (nextBtn) {
                await nextBtn.click();
                log('Hotmail: clicked Next');
            }

            // Wait for page transition — MS redirects after email
            // After email, Microsoft may show different UIs depending on the account:
            //   Variant A: "Use your password" link is visible directly
            //   Variant B: "Verify your email" screen with "Use your password" link
            //   Variant C: "Other ways to sign in" must be clicked first, then "Use your password" appears
            //   Variant D: "Other ways to sign in" then "Password" option then password field
            await emailPage.waitForTimeout(4000);
            const afterNextUrl = emailPage.url();
            log(`Hotmail: after Next URL = ${afterNextUrl}`);

            // Check if already redirected to inbox (auto-login via session cookie)
            if (afterNextUrl.includes('/mail') && afterNextUrl.includes('outlook.live.com')) {
                log('Hotmail: auto-login detected, already on inbox. Skipping password...');
            } else {

            // --- STEP A: Handle "Other ways to sign in" if present ---
            // Some MS login variants hide the password option behind this link
            const otherWaysSelectors = [
                ':text("Other ways to sign in")',
                ':text-matches("other ways to sign", "i")',
                ':text-matches("other ways to sign in", "i")',
                'a:has-text("Other ways to sign")',
                'span:has-text("Other ways to sign")',
                'button:has-text("Other ways to sign")',
            ];
            for (const sel of otherWaysSelectors) {
                const otherWaysBtn = await emailPage.$(sel);
                if (otherWaysBtn && await otherWaysBtn.isVisible().catch(() => false)) {
                    await otherWaysBtn.click();
                    log(`Hotmail: clicked "Other ways to sign in" via ${sel}`);
                    await emailPage.waitForTimeout(3000);
                    break;
                }
            }

            // --- STEP B: Click "Use your password" or "Password" option ---
            // After "Other ways to sign in" (or directly), find and click the password option
            const usePwSelectors = [
                ':text("Use your password")',
                ':text("use your password")',
                ':text("Password")',
                'a:has-text("password"), button:has-text("password")',
                'span:has-text("Use your password")',
                'span:has-text("Password")',
                '#aadTile, #aadTileTitle',
            ];
            for (const sel of usePwSelectors) {
                const usePwBtn = await emailPage.$(sel);
                if (usePwBtn && await usePwBtn.isVisible().catch(() => false)) {
                    await usePwBtn.click();
                    log(`Hotmail: clicked "Use your password" via ${sel}`);
                    await emailPage.waitForTimeout(3000);
                    break;
                }
            }

            // --- STEP C: Handle password entry ---
            // But first check if auto-login redirected us away from login page
            const afterPwWaitUrl = emailPage.url();
            if (!afterPwWaitUrl.includes('login') && !afterPwWaitUrl.includes('live.com')) {
                log('Hotmail: auto-login detected (already on inbox). Skipping password...');
            } else {
                // Wait for password field — MS Fluent UI may use #passwordEntry or #i0118
                let passField = await emailPage.waitForSelector(
                    'input[type="password"]:visible, input#passwordEntry:visible, input#i0118:visible',
                    { timeout: 20000 }
                ).catch(() => null);

                if (passField && profile.pass_email) {
                    await passField.click();
                    await passField.fill(profile.pass_email);
                    log('Hotmail: password entered');

                    await emailPage.waitForTimeout(500);
                    // Submit button — Fluent UI <button>Next</button> may not have type="submit"
                    const signInBtn = await emailPage.waitForSelector(
                        'input[type="submit"]:visible, button[type="submit"]:visible, #idSIButton9, button:has-text("Next"):visible, button:has-text("Sign in"):visible',
                        { timeout: 8000 }
                    ).catch(() => null);
                    if (signInBtn) {
                        await signInBtn.click();
                        log('Hotmail: clicked Sign in');
                    }

                    await emailPage.waitForTimeout(5000);
                    log(`Hotmail: after sign-in URL = ${emailPage.url()}`);

                    // Dismiss "Stay signed in?" if present
                    const stayBtn = await emailPage.waitForSelector(
                        'input[type="submit"]:visible, button[type="submit"]:visible, #idSIButton9, button:has-text("Yes"):visible',
                        { timeout: 5000 }
                    ).catch(() => null);
                    if (stayBtn) {
                        await stayBtn.click();
                        log('Hotmail: dismissed "Stay signed in?" prompt');
                        await emailPage.waitForTimeout(3000);
                    }
                } else if (passField && !profile.pass_email) {
                    log('Hotmail: password field found but no pass_email set. Waiting 60s for manual login...');
                    await emailPage.waitForTimeout(60000);
                } else {
                    // Check if we're already redirected to inbox (auto-login via session cookie)
                    const currentPwUrl = emailPage.url();
                    if (!currentPwUrl.includes('login') && !currentPwUrl.includes('live.com')) {
                        log('Hotmail: password field not needed, already on inbox.');
                    } else {
                        // Debug: log all input elements on the page
                        const debugInfo = await emailPage.evaluate(() => {
                            const inputs = document.querySelectorAll('input');
                            const info = [];
                            for (const inp of inputs) {
                                if (inp.type === 'hidden' || inp.type === 'submit') continue;
                                info.push({
                                    type: inp.type,
                                    name: inp.getAttribute('name') || '',
                                    id: inp.id || '',
                                    placeholder: inp.getAttribute('placeholder') || '',
                                    visible: inp.offsetParent !== null
                                });
                            }
                            return info;
                        }).catch(() => []);
                        log(`Hotmail: debug inputs found: ${JSON.stringify(debugInfo)}`);

                        // Also log visible buttons to help debug
                        const debugBtns = await emailPage.evaluate(() => {
                            const buttons = document.querySelectorAll('button, input[type="submit"]');
                            const info = [];
                            for (const b of buttons) {
                                if (b.offsetParent !== null) {
                                    info.push({ tag: b.tagName, id: b.id || '', text: (b.innerText || b.value || '').substring(0, 60).trim() });
                                }
                            }
                            return info;
                        }).catch(() => []);
                        log(`Hotmail: debug visible buttons: ${JSON.stringify(debugBtns)}`);

                        log('Hotmail: password field not found. Waiting 60s for manual login...');
                        await emailPage.waitForTimeout(60000);
                    }
                }
            }

            } // end else (not auto-login)

            log('Hotmail: sign-in step completed');
        } else {
            log('Hotmail: already logged in');
        }

        // Ensure we're on the inbox page after login
        const finalUrl = emailPage.url();
        if (!finalUrl.includes('/mail') && !finalUrl.includes('outlook.live.com')) {
            log(`Redirecting to inbox from: ${finalUrl}`);
            await emailPage.goto('https://outlook.live.com/mail/', {
                waitUntil: 'domcontentloaded',
                timeout: 20000
            }).catch(() => null);
            await emailPage.waitForTimeout(5000);
        }

        // Poll inbox for TikTok verification email
        log('Polling Hotmail inbox for TikTok verification email...');
        const maxPollTime = 2 * 60 * 1000;
        const pollStart = Date.now();
        const processedEmails = new Set();  // email text fingerprints already checked

        while (Date.now() - pollStart < maxPollTime) {
            // Reload inbox to get latest emails
            await emailPage.reload({ waitUntil: 'domcontentloaded' }).catch(() => null);
            await emailPage.waitForTimeout(3000);

            // Collect text fingerprints of all TikTok emails currently in inbox
            const emailIds = await emailPage.evaluate(() => {
                const results = [];
                const allElements = document.querySelectorAll(
                    'div[role="option"], div[role="link"], div[class*="row"], ' +
                    'div[class*="message"], div[class*="item"], span[class*="subject"]'
                );
                for (const el of allElements) {
                    const text = (el.innerText || el.getAttribute('aria-label') || el.textContent || '').toLowerCase();
                    if (text.includes('tiktok') || text.includes('tik tok')
                        || text.includes('verification code') || text.includes('security code')
                        || text.includes('login code') || text.includes('sign-in code')
                        || text.includes('mã xác minh')) {
                        // Use first 100 chars as fingerprint (subject + sender, skip relative timestamps)
                        results.push(text.substring(0, 100).replace(/\d+m(?:in)?\s*ago|just now|\d+:\d+\s*[ap]m/gi, ''));
                    }
                }
                return results;
            }).catch(() => []);

            if (emailIds.length > 0) {
                log(`Found ${emailIds.length} TikTok email(s) in inbox`);

                // Try each unprocessed email, newest first
                for (let i = 0; i < emailIds.length; i++) {
                    const emailFingerprint = emailIds[i];
                    if (processedEmails.has(emailFingerprint)) {
                        log(`Email #${i + 1} already processed, skipping...`);
                        continue;
                    }
                    processedEmails.add(emailFingerprint);

                    // Click this specific email by index
                    const clicked = await emailPage.evaluate((index) => {
                        const allElements = document.querySelectorAll(
                            'div[role="option"], div[role="link"], div[class*="row"], ' +
                            'div[class*="message"], div[class*="item"], span[class*="subject"]'
                        );
                        const matches = [];
                        for (const el of allElements) {
                            const text = (el.innerText || el.getAttribute('aria-label') || el.textContent || '').toLowerCase();
                            if (text.includes('tiktok') || text.includes('tik tok')
                                || text.includes('verification code') || text.includes('security code')
                                || text.includes('login code') || text.includes('sign-in code')
                                || text.includes('mã xác minh')) {
                                matches.push(el);
                            }
                        }
                        if (index < matches.length) {
                            const clickTarget = matches[index].closest('[role="option"], [role="link"], div[class*="row"], div[class*="message"]') || matches[index];
                            clickTarget.click();
                            return true;
                        }
                        return false;
                    }, i).catch(() => false);

                    if (!clicked) continue;

                    log(`Opened TikTok email #${i + 1}, extracting code...`);
                    await emailPage.waitForTimeout(5000);

                    const code = await emailPage.evaluate(() => {
                        const body = (document.body.innerText || '').replace(/\s+/g, ' ');
                        const patterns = [
                            /\b(\d{6})\b/,
                            /\b(\d{5})\b/,
                            /\b(\d{4})\b/,
                            /code[:\s]*(\d{4,6})/i,
                            /(\d{4,6})\s*(?:is|your|security|verification)/i,
                            /verif[yi].{0,20}?(\d{4,6})/i,
                        ];
                        for (const pattern of patterns) {
                            const match = body.match(pattern);
                            if (match && match[1]) {
                                const code = match[1];
                                const blocked = ['2022', '2023', '2024', '2025', '2026', '2027', '2028'];
                                if (!blocked.includes(code) && code.length >= 4 && code.length <= 6) {
                                    return code;
                                }
                            }
                        }
                        return null;
                    });

                    if (code && !triedCodes.has(code)) {
                        triedCodes.add(code);
                        log(`Verification code extracted from email #${i + 1}: ${code}`);
                        return code;
                    } else if (code) {
                        log(`Email #${i + 1} code ${code} already tried, checking next email...`);
                        // Go back to inbox to try next email
                        await emailPage.goto('https://outlook.live.com/mail/', {
                            waitUntil: 'domcontentloaded', timeout: 15000
                        }).catch(() => null);
                        await emailPage.waitForTimeout(3000);
                    } else {
                        log(`Email #${i + 1}: could not extract code, checking next...`);
                        await emailPage.goto('https://outlook.live.com/mail/', {
                            waitUntil: 'domcontentloaded', timeout: 15000
                        }).catch(() => null);
                        await emailPage.waitForTimeout(3000);
                    }
                }

                log('All visible TikTok emails processed, waiting for new email...');
            } else {
                log('No TikTok emails in inbox yet, waiting 10s...');
            }

            await emailPage.waitForTimeout(10000);
        }

        log('Timed out waiting for verification email');
        return null;
    } finally {
        await emailPage.close().catch(() => null);
    }
}

async function runTikTokLogin(profile) {
    const profileId = profile.id;
    const userDataDir = path.join(PROFILES_DIR, profile.name);

    const log = (msg) => {
        const entry = `[${new Date().toISOString()}] [${profile.name}][LOGIN] ${msg}\n`;
        console.log(entry.trim());
        try {
            fs.appendFileSync(path.join(__dirname, 'automation.log'), entry);
        } catch (e) {}
    };

    const browserOptions = buildBrowserLaunchOptions(profile, { parseProxy });

    const browser = await launchProfileBrowser(userDataDir, profile, browserOptions);
    await applyProfileFingerprint(browser, profile);
    const session = {
        browser,
        stop: false,
        stats: { step: 'initializing', startedAt: Date.now() }
    };
    loggingInProfiles.set(profileId, session);
    db.prepare("UPDATE profiles SET status = ? WHERE id = ?").run('logging_in', profileId);

    log('Login session started');

    try {
        const tiktokPage = await browser.newPage();

        // --- STEP 0: Try cookie-based login first ---
        const hasCookies = profile.cookies && profile.cookies.trim();
        if (hasCookies) {
            try {
                let cookies;
                try {
                    cookies = JSON.parse(profile.cookies);
                } catch (jsonErr) {
                    // Try parsing raw cookie string format (name1=value1; name2=value2)
                    cookies = profile.cookies.split(';').map(part => {
                        const equalIdx = part.indexOf('=');
                        if (equalIdx === -1) return null;
                        const name = part.substring(0, equalIdx).trim();
                        const value = part.substring(equalIdx + 1).trim();
                        if (!name) return null;
                        return {
                            name,
                            value,
                            domain: '.tiktok.com',
                            path: '/'
                        };
                    }).filter(Boolean);
                }

                if (Array.isArray(cookies) && cookies.length > 0) {
                    log(`Injecting ${cookies.length} cookies from stored profile...`);
                    await browser.addCookies(cookies);

                    // Navigate to TikTok to check login state
                    await tiktokPage.goto('https://www.tiktok.com/', {
                        waitUntil: 'domcontentloaded',
                        timeout: 30000
                    });
                    await tiktokPage.waitForTimeout(3000);

                    const currentUrl = tiktokPage.url();
                    log('Checking login state via profile elements...');
                    const isLoggedIn = await tiktokPage.waitForSelector('#header-profile-avatar, [data-e2e="profile-icon"], [data-e2e="avatar-icon"]', { timeout: 6000, state: 'visible' })
                        .then(() => true)
                        .catch(() => false);

                    if (isLoggedIn) {
                        log('Login via cookies successful! Current URL: ' + currentUrl);
                        session.stats.step = 'cookie_login_complete';
                        // Refresh cookies from browser for future use
                        const freshCookies = await browser.cookies();
                        db.prepare('UPDATE profiles SET cookies = ? WHERE id = ?')
                            .run(JSON.stringify(freshCookies), profileId);
                        return;
                    }
                    log('Cookie login failed (profile avatar not found), falling back to email/password...');
                }
            } catch (e) {
                log(`Cookie injection failed: ${e.message}, falling back to email/password...`);
            }
        }

        // --- STEP 1: Navigate to TikTok login ---
        log('Navigating to TikTok login page...');
        await tiktokPage.goto('https://www.tiktok.com/login?redirect_url=https%3A%2F%2Fwww.tiktok.com%2Ftiktokstudio&enter_method=redirect&enter_from=tiktokstudio', {
            waitUntil: 'domcontentloaded',
            timeout: 30000
        });
        await tiktokPage.waitForTimeout(3000);
        session.stats.step = 'tiktok_login_page';

        // --- STEP 2: Detect if already logged in ---
        let currentUrl = tiktokPage.url();
        if (!currentUrl.includes('/login') && !currentUrl.includes('/passport')) {
            log('Already logged in - current URL: ' + currentUrl);
            session.stats.step = 'already_logged_in';
            return;
        }

        // --- STEP 3: Choose email login ---
        await engageDismissPopups(tiktokPage, log);

        const phoneEmailSelectors = [
            'a:has-text("Use phone"), button:has-text("phone"), :text("Use phone / email")',
            ':text-matches("phone.*email", "i")',
            ':text-matches("email.*username", "i")',
        ];
        let phoneEmailBtn = null;
        for (const sel of phoneEmailSelectors) {
            phoneEmailBtn = await tiktokPage.$(sel);
            if (phoneEmailBtn && await phoneEmailBtn.isVisible().catch(() => false)) break;
            phoneEmailBtn = null;
        }
        if (phoneEmailBtn) {
            await phoneEmailBtn.click();
            await tiktokPage.waitForTimeout(2000);
            log('Clicked "Use phone / email / username"');
        }

        const emailLoginSelectors = [
            ':text-matches("Log in with email", "i")',
            'a:has-text("email"), :text-matches("email or username", "i")',
        ];
        let emailLoginLink = null;
        for (const sel of emailLoginSelectors) {
            emailLoginLink = await tiktokPage.$(sel);
            if (emailLoginLink && await emailLoginLink.isVisible().catch(() => false)) break;
            emailLoginLink = null;
        }
        if (emailLoginLink) {
            await emailLoginLink.click();
            await tiktokPage.waitForTimeout(2000);
            log('Clicked "Log in with email"');
        }

        session.stats.step = 'entering_credentials';

        // --- STEP 4: Enter email ---
        const emailSelectors = [
            'input[placeholder*="email" i]',
            'input[placeholder*="username" i]',
            'input[name="email"]',
            'input[name="username"]',
        ];
        let emailInput = null;
        for (const sel of emailSelectors) {
            emailInput = await tiktokPage.waitForSelector(sel, { timeout: 5000, state: 'visible' }).catch(() => null);
            if (emailInput) break;
        }
        if (!emailInput) {
            // Fallback: first visible text input
            const textInputs = await tiktokPage.$$('input[type="text"]:visible, input:not([type="password"]):not([type="hidden"]):visible');
            if (textInputs.length > 0) emailInput = textInputs[0];
        }
        if (!emailInput) throw new Error('Could not find email input on TikTok login page');

        await emailInput.click();
        await emailInput.fill('');
        await emailInput.type(profile.email, { delay: 80 });
        log('Email entered');
        session.stats.step = 'email_entered';

        // --- STEP 5: Enter password ---
        const passwordInput = await tiktokPage.waitForSelector(
            'input[type="password"]',
            { timeout: 5000, state: 'visible' }
        ).catch(() => null);
        if (!passwordInput) throw new Error('Could not find password input');

        await passwordInput.click();
        await passwordInput.fill('');
        await passwordInput.type(profile.pass, { delay: 80 });
        log('Password entered');
        session.stats.step = 'password_entered';

        // --- STEP 6: Click login button ---
        const loginButtonSelectors = [
            'button:has-text("Log in"):not(:has-text("Log in with"))',
            'button[type="submit"]:has-text("Log")',
            'button:has-text("Login")',
            'button:has-text("Sign in")',
        ];
        let loginButton = null;
        for (const sel of loginButtonSelectors) {
            loginButton = await tiktokPage.$(sel);
            if (loginButton && await loginButton.isVisible().catch(() => false)
                && !await loginButton.isDisabled().catch(() => false)) break;
            loginButton = null;
        }
        if (!loginButton) throw new Error('Could not find active login button');

        await loginButton.click();
        log('Login button clicked');
        session.stats.step = 'submitted_credentials';
        await tiktokPage.waitForTimeout(3000);

        // --- STEP 7: Handle captcha & verification code ---
        const captchaMaxWait = 5 * 60 * 1000;
        const captchaStart = Date.now();
        let captchaDetected = false;

        while (Date.now() - captchaStart < captchaMaxWait) {
            if (session.stop) throw new Error('Login stopped by user');

            const currentUrl = tiktokPage.url();
            if (!currentUrl.includes('/login') && !currentUrl.includes('/passport')) {
                log('Redirected away from login page: ' + currentUrl);
                break;
            }

            // Also check if we're on a verification code screen — break immediately
            const pageState = await tiktokPage.evaluate(() => {
                const bodyText = (document.body.innerText || '').toLowerCase();
                const captchaKeywords = ['captcha', 'slide to verify', 'puzzle', 'slider',
                    'security check', 'robot', '验证', 'tsec', 'are you a human',
                    'drag the slider', 'rotate the image'];
                const codeKeywords = ['verification code', 'security code', 'verify your',
                    'confirm your identity', 'enter the code', 'enter code',
                    'mã xác minh', 'nhập mã', '6-digit code', '6 digit code',
                    'authentication code', 'login code', 'sign-in code',
                    'send code', 'sent a code', 'we sent', 'enter confirmation code'];

                const hasCaptcha = captchaKeywords.some(t => bodyText.includes(t));
                const hasCodeScreen = codeKeywords.some(t => bodyText.includes(t));

                // Also check for code input fields
                const codeInputs = document.querySelectorAll(
                    'input[placeholder*="code" i], input[placeholder*="verification" i], ' +
                    'input[placeholder*="6-digit" i], input[name*="code" i], input[name*="verify" i]'
                );

                return {
                    hasCaptcha,
                    hasCodeScreen: hasCodeScreen || codeInputs.length > 0,
                    bodyText: bodyText.substring(0, 500)
                };
            }).catch(() => ({ hasCaptcha: false, hasCodeScreen: false, bodyText: '' }));

            if (pageState.hasCodeScreen) {
                log('Verification code screen detected. Proceeding to retrieve code...');
                session.stats.step = 'code_screen_detected';
                break;
            }

            if (pageState.hasCaptcha && !captchaDetected) {
                captchaDetected = true;
                log('CAPTCHA detected! Waiting for user to solve it manually...');
                session.stats.step = 'waiting_captcha';
            }

            if (captchaDetected && !pageState.hasCaptcha) {
                log('CAPTCHA appears solved. Checking login state...');
                session.stats.step = 'captcha_solved';
                await tiktokPage.waitForTimeout(3000);
                break;
            }

            // Check for errors
            const errorTexts = [
                'incorrect password', 'wrong password', 'too many attempts',
                'does not exist', 'account not found', 'suspended', 'banned'
            ];
            const bodyText = pageState.bodyText;
            for (const errText of errorTexts) {
                if (bodyText.includes(errText)) {
                    throw new Error(`Login rejected: ${errText}`);
                }
            }

            await tiktokPage.waitForTimeout(2000);
        }

        // --- STEP 8: Check login result ---
        currentUrl = tiktokPage.url();
        if (!currentUrl.includes('/login') && !currentUrl.includes('/passport')) {
            log('Login successful! Redirected to: ' + currentUrl);
            session.stats.step = 'complete';
            return;
        }

        // --- STEP 9: Handle verification flow ---
        // STEP 9a: TikTok may show "Verify it's really you" screen — click email option first
        const verifyIdentityIndicators = [
            'verify it\'s really you',
            'verify your identity',
            'choose a verification method',
            'select a verification method',
            'xác minh danh tính',
        ];
        const bodyTextLower = (await tiktokPage.evaluate(() =>
            (document.body.innerText || '').toLowerCase()
        ).catch(() => '')) || '';

        const isVerifyIdentityScreen = verifyIdentityIndicators.some(ind =>
            bodyTextLower.includes(ind)
        );

        if (isVerifyIdentityScreen) {
            log('"Verify identity" screen detected. Clicking email option...');
            const emailOptionSelectors = [
                'div[class*="pc-home-item"]',               // TikTok email option container
                'div[class*="home-item"]',                  // fallback
                ':text("Email")',                           // "Email" text in the option
                ':text-matches("email", "i")',              // case-insensitive email text
                'div[class*="item"]:has-text("Email")',     // item containing Email text
                'div[class*="item"]:has-text("hotmail")',  // item containing hotmail
                'div[class*="item"]:has-text("gmail")',    // item containing gmail
            ];
            for (const sel of emailOptionSelectors) {
                const opt = await tiktokPage.$(sel);
                if (opt && await opt.isVisible().catch(() => false)) {
                    await opt.click();
                    log(`Clicked email option via ${sel}`);
                    await tiktokPage.waitForTimeout(5000);
                    break;
                }
            }
            // After clicking email option, look for "Send code" or similar confirmation button
            // The button may take a moment to become enabled
            await tiktokPage.waitForTimeout(2000);
            const sendBtnSelectors = [
                'button:has-text("Send code"):not([disabled])',
                'button:has-text("Send")',
                'button:has-text("Verify")',
                'button:has-text("Next")',
                'button:has-text("Continue")',
                'button:has-text("Confirm")',
                ':text("Send code")',
                'div[role="button"]:has-text("Send")',
            ];
            for (const sel of sendBtnSelectors) {
                try {
                    const btn = await tiktokPage.waitForSelector(sel, { timeout: 5000, state: 'visible' });
                    if (btn) {
                        const disabled = await btn.isDisabled().catch(() => false);
                        if (!disabled) {
                            await btn.click({ force: true });
                            log(`Clicked "${(await btn.innerText().catch(() => sel))}" via ${sel}`);
                            session.stats.step = 'code_sent';
                            await tiktokPage.waitForTimeout(45000);
                            break;
                        }
                    }
                } catch (e) { /* selector not found or not enabled, try next */ }
            }
        }

        // STEP 9b: Look for and click any button that triggers sending the verification code
        const sendCodeSelectors = [
            'button:has-text("Send code")',
            'button:has-text("send code")',
            ':text("Send code")',
            'button:has-text("Verify")',
            'button:has-text("Send")',
            'button:has-text("Next")',
            'button:has-text("Continue")',
            'button:has-text("Confirm")',
            'button:has-text("Yes")',
            ':text-matches("send.*code", "i")',
            ':text-matches("gửi.*mã", "i")',
            ':text-matches("use.*email", "i")',
            ':text-matches("confirm.*email", "i")',
            ':text-matches("select.*email", "i")',
            'div[role="button"]:has-text("Send")',
            'div[role="button"]:has-text("Continue")',
        ];

        let sendBtnClicked = false;
        for (const sel of sendCodeSelectors) {
            const sendBtn = await tiktokPage.$(sel);
            if (sendBtn && await sendBtn.isVisible().catch(() => false)
                && !await sendBtn.isDisabled().catch(() => true)) {
                await sendBtn.click();
                log(`Clicked "Send code" button via ${sel}`);
                session.stats.step = 'code_sent';
                sendBtnClicked = true;
                // Wait for TikTok to send the email — new email needs time to arrive in inbox
                await tiktokPage.waitForTimeout(45000);
                break;
            }
        }

        if (!sendBtnClicked) {
            // Debug: log visible buttons on page
            const btns = await tiktokPage.evaluate(() => {
                const buttons = document.querySelectorAll('button, div[role="button"], a[role="button"], span[role="button"]');
                const info = [];
                for (const b of buttons) {
                    if (b.offsetParent !== null) {
                        info.push((b.innerText || b.textContent || '').substring(0, 60).trim());
                    }
                }
                return info.filter(t => t.length > 0);
            }).catch(() => []);
            log(`Debug: visible buttons on page: ${JSON.stringify(btns)}`);
        }

        // Now look for the code input field
        const codeInputSelectors = [
            'input[placeholder*="code" i]',
            'input[placeholder*="verification" i]',
            'input[placeholder*="6-digit" i]',
            'input[placeholder*="6 digit" i]',
            'input[name*="code" i]',
            'input[name*="verify" i]',
            'input[aria-label*="code" i]',
            'input[aria-label*="verification" i]',
            'input[type="text"]:not([placeholder*="email" i]):not([placeholder*="phone" i]):not([placeholder*="password" i])',
            'input:not([type="hidden"]):not([type="password"]):not([type="email"]):not([type="submit"])',
        ];

        let codeInput = null;
        for (const sel of codeInputSelectors) {
            codeInput = await tiktokPage.$(sel);
            if (codeInput && await codeInput.isVisible().catch(() => false)) break;
            codeInput = null;
        }

        // Also check for verification text on page
        const hasVerificationText = await tiktokPage.evaluate(() => {
            const text = (document.body.innerText || '').toLowerCase();
            return text.includes('verification code') || text.includes('security code')
                || text.includes('confirm your identity') || text.includes('enter the code')
                || text.includes('mã xác minh') || text.includes('nhập mã');
        }).catch(() => false);

        if (hasVerificationText || codeInput) {
            log('Verification code required. Opening Hotmail to retrieve code...');
            session.stats.step = 'retrieving_code';

            const triedCodes = new Set();
            let verified = false;

            for (let retry = 0; retry < 3 && !verified; retry++) {
                if (session.stop) break;
                if (retry > 0) log(`Retry attempt ${retry + 1}/3 for verification code...`);

                let code = null;
                try {
                    code = await retrieveVerificationCode(browser, profile, log, triedCodes);
                } catch (err) {
                    log(`Error retrieving verification code: ${err.message}`);
                    if (retry < 2) {
                        log('Will retry...');
                        continue;
                    }
                    break;
                }

                if (!code) {
                    log('Could not retrieve verification code from email');
                    break;
                }

                log(`Retrieved verification code (${code}). Hotmail tab closed. Waiting 2s before entering code...`);
                await tiktokPage.waitForTimeout(2000);

                // Always re-find code input — page may have changed during Hotmail retrieval
                codeInput = null;
                for (const sel of codeInputSelectors) {
                    codeInput = await tiktokPage.$(sel);
                    if (codeInput && await codeInput.isVisible().catch(() => false)) break;
                    codeInput = null;
                }
                if (!codeInput) {
                    log('Could not find code input field after retrieving code');
                    break;
                }

                // Focus and type code character by character, plus set native value as fallback
                try {
                    await codeInput.focus().catch(() => {});
                    await codeInput.click().catch(() => {});
                    await tiktokPage.keyboard.press('Control+A').catch(() => {});
                    await tiktokPage.keyboard.press('Backspace').catch(() => {});
                    await codeInput.type(code, { delay: 100 }).catch(() => {});
                } catch (e) {}

                await codeInput.evaluate((el, val) => {
                    if (el.value !== val) {
                        const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
                            window.HTMLInputElement.prototype, 'value'
                        ).set;
                        nativeInputValueSetter.call(el, val);
                        el.dispatchEvent(new Event('input', { bubbles: true }));
                        el.dispatchEvent(new Event('change', { bubbles: true }));
                    }
                }, code);

                log(`Verification code ${code} entered.`);
                await tiktokPage.waitForTimeout(1000);

                // Press Enter & Click submit button
                await tiktokPage.keyboard.press('Enter').catch(() => {});
                const verifyBtn = await tiktokPage.$('button:has-text("Verify"), button:has-text("Submit"), button:has-text("Confirm"), button:has-text("Next"), button[type="submit"]');
                if (verifyBtn && await verifyBtn.isVisible().catch(() => false)) {
                    await verifyBtn.click({ force: true }).catch(() => {});
                    log('Clicked verify/submit button');
                }

                // Poll for login success or explicit error for up to 15 seconds
                log('Waiting for TikTok login verification response...');
                let isSuccess = false;
                let hasExplicitError = false;

                for (let poll = 0; poll < 15; poll++) {
                    await tiktokPage.waitForTimeout(1000);
                    const currentUrl = tiktokPage.url();

                    // Check URL redirection
                    if (!currentUrl.includes('/login') && !currentUrl.includes('/passport')) {
                        isSuccess = true;
                        break;
                    }

                    // Check session cookies
                    try {
                        const cookies = await browser.cookies();
                        const hasSessionCookie = cookies.some(c => c.name === 'sessionid' || c.name === 'sessionid_ss' || c.name === 'sid_tt');
                        if (hasSessionCookie) {
                            isSuccess = true;
                            break;
                        }
                    } catch (e) {}

                    // Check avatar / logged in elements
                    const avatarFound = await tiktokPage.$('[data-e2e="user-avatar"], [data-e2e="profile-icon"], header img, a[href*="/@"]').catch(() => null);
                    if (avatarFound && await avatarFound.isVisible().catch(() => false)) {
                        isSuccess = true;
                        break;
                    }

                    // Check for explicit error message on page
                    const pageText = await tiktokPage.evaluate(() => (document.body.innerText || '').toLowerCase()).catch(() => '');
                    if (pageText.includes('incorrect code') || pageText.includes('invalid code') || pageText.includes('mã không đúng') || pageText.includes('expired') || pageText.includes('too many attempts')) {
                        hasExplicitError = true;
                        log('TikTok reported incorrect/invalid verification code.');
                        break;
                    }
                }

                if (isSuccess) {
                    log('Login successful after verification!');
                    verified = true;
                    session.stats.step = 'complete';
                    return;
                }

                if (!hasExplicitError) {
                    log('Verification submitted. Waiting additional 10s for page transition...');
                    await tiktokPage.waitForTimeout(10000);
                    const checkUrl = tiktokPage.url();
                    if (!checkUrl.includes('/login') && !checkUrl.includes('/passport')) {
                        log('Login successful after verification!');
                        verified = true;
                        session.stats.step = 'complete';
                        return;
                    }
                }

                log(`Verification code ${code} rejected or expired. Will retry...`);
                session.stats.step = 'verification_retrying';
            }

            if (!verified) {
                log('Verification code attempts exhausted or failed. Waiting for manual verification...');
                session.stats.step = 'awaiting_manual_verification';
                // Wait for user to handle manually
                for (let i = 0; i < 60; i++) {
                    if (session.stop) break;
                    await tiktokPage.waitForTimeout(5000);
                    const url = tiktokPage.url();
                    if (!url.includes('/login') && !url.includes('/passport')) {
                        log('Login completed (manually)!');
                        session.stats.step = 'complete';
                        return;
                    }
                }
            }
        } else {
            log('After login: on page but no clear success/error. URL: ' + currentUrl);
            session.stats.step = 'unclear_state';
        }

    } catch (err) {
        log(`Login error: ${err.message}`);
        session.stats.step = 'error';
        session.stats.error = err.message;
    } finally {
        // Save cookies for future logins if login was successful
        const successSteps = ['complete', 'already_logged_in'];
        if (successSteps.includes(session.stats.step)) {
            try {
                const cookies = await browser.cookies();
                if (cookies && cookies.length > 0) {
                    db.prepare('UPDATE profiles SET cookies = ? WHERE id = ?')
                        .run(JSON.stringify(cookies), profileId);
                    log(`Saved ${cookies.length} cookies to profile`);
                }
            } catch (e) {
                log(`Failed to save cookies: ${e.message}`);
            }
            log('Login successful! Keeping browser open for 10 seconds before closing...');
            await tiktokPage.waitForTimeout(10000).catch(() => new Promise(r => setTimeout(r, 10000)));
        }
        loggingInProfiles.delete(profileId);
        await browser.close().catch(() => null);
        db.prepare("UPDATE profiles SET status = 'idle' WHERE id = ?").run(profileId);
        log('Login session ended, browser closed.');
    }
}

// =============================================
// END LOGIN TIKTOK SESSION
// =============================================

const dismissPopups = async (page) => {
    if (!page) return false;

    // --- Xử lý banner "A video you were editing wasn't saved" (không phải modal) ---
    // Banner này xuất hiện ở TOP trang, không phải role="dialog"
    try {
        const draftBanner = await page.$('div:has-text("wasn\'t saved"):has(button:has-text("Discard")), div:has-text("Continue editing?"):has(button:has-text("Discard"))');
        if (draftBanner && await draftBanner.isVisible()) {
            const discardBtn = await page.$('button:has-text("Discard")');
            if (discardBtn && await discardBtn.isVisible()) {
                await discardBtn.click();
                console.log('[dismissPopups] Dismissed draft banner "wasn\'t saved" → Discard');
                await page.waitForTimeout(500);
                return true;
            }
        }
    } catch (e) { /* ignore */ }

    // Các selector để tìm modal/popup - theo thứ tự ưu tiên (cụ thể nhất trước)
    const modalSelectors = [
        'div[role="dialog"]',
        'div.TUXModal:not(.TUXModal-overlay)',   // TikTok modal chính (không phải overlay)
        'div[class*="common-modal"]:not([class*="overlay"])',
        'div[class*="modal"]:not([class*="overlay"])',
        'div[class*="Modal"]:not([class*="overlay"])',
        'div[class*="portal"]',
        'div[class*="dialog"]',
    ];

    for (const modalSel of modalSelectors) {
        try {
            // Dùng $$ để lấy TẤT CẢ elements match, không chỉ phần tử đầu tiên
            const modals = await page.$$(modalSel);
            for (const modal of modals) {
                try {
                    if (!await modal.isVisible()) continue;

                    const text = await modal.innerText().catch(() => '');
                    if (!text.trim()) continue;

                    // --- Popup "Turn on automatic content checks?" ---
                    // → Click Cancel để từ chối (không muốn bật)
                    if (text.includes("automatic content checks") || text.includes("content checks") || text.includes("Turn on automatic")) {
                        const cancelBtn = await modal.$('button:has-text("Cancel")');
                        if (cancelBtn && await cancelBtn.isVisible()) {
                            await cancelBtn.click();
                            console.log('[dismissPopups] Dismissed "Turn on automatic content checks" popup → Cancel');
                            return true;
                        }
                    }

                    // --- Popup "Are you sure you want to exit?" ---
                    // → Click Cancel để ở lại trang upload
                    if (text.includes("Are you sure you want to exit") || text.includes("want to leave") || text.includes("Leave page")) {
                        const cancelBtn = await modal.$('button:has-text("Cancel"), button:has-text("Stay"), button:has-text("No")');
                        if (cancelBtn && await cancelBtn.isVisible()) {
                            await cancelBtn.click();
                            console.log('[dismissPopups] Dismissed "exit/leave" confirmation popup → Cancel/Stay');
                            return true;
                        }
                    }

                    // --- Popup "Discard this post?" ---
                    if (text.includes("Discard this post") || text.includes("discarded permanently")) {
                        const notNowBtn = await modal.$('button:has-text("Not now")');
                        if (notNowBtn && await notNowBtn.isVisible()) {
                            await notNowBtn.click();
                            console.log('[dismissPopups] Dismissed "Discard this post?" popup → Not now');
                            return true;
                        }
                        const discardBtn = await modal.$('button:has-text("Discard")');
                        if (discardBtn && await discardBtn.isVisible()) {
                            await discardBtn.click();
                            console.log('[dismissPopups] Dismissed "Discard this post?" popup → Discard');
                            return true;
                        }
                    }

                    // --- Các popup chung: Got it, Allow, Skip, OK ---
                    const genericBtnSelectors = [
                        'button:has-text("Got it")',
                        'button:has-text("Allow")',
                        'button:has-text("Not now")',
                        'button:has-text("Skip")',
                        'button:has-text("OK")',
                        'button:has-text("Okay")',
                        'button:has-text("Close")',
                    ];
                    for (const btnSel of genericBtnSelectors) {
                        const btn = await modal.$(btnSel);
                        if (btn && await btn.isVisible()) {
                            await btn.click();
                            console.log(`[dismissPopups] Dismissed generic popup → ${btnSel}`);
                            return true;
                        }
                    }
                } catch (innerE) { /* ignore per-modal errors */ }
            }
        } catch (e) { /* ignore selector errors */ }
    }
    return false;
};



// Background Scheduler
function checkAndRunSchedules() {
    const now = new Date();
    const currentTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

    try {
        // Find all profiles that have a schedule matching the current time
        const scheduledProfiles = db.prepare(`
            SELECT DISTINCT p.* 
            FROM profiles p
            JOIN profile_schedules ps ON p.id = ps.profile_id
            WHERE ps.time = ?
        `).all(currentTime);

        if (scheduledProfiles.length > 0) {
            console.log(`[Scheduler] Found ${scheduledProfiles.length} profiles to run at ${currentTime}`);
            scheduledProfiles.forEach(profile => {
                if (!runningProfiles.has(profile.id) && !processingProfiles.has(profile.id)) {
                    console.log(`[Scheduler] Triggering automation for: ${profile.name}`);
                    runSingleProfile(profile).catch(err => console.error(`[Scheduler] Error running ${profile.name}:`, err));
                } else {
                    console.log(`[Scheduler] Profile ${profile.name} is already running or processing a video, skipping scheduled trigger.`);
                }
            });
        }
    } catch (err) {
        console.error('[Scheduler] Database error:', err);
    }
}

// Run every minute (offset by a few seconds to avoid missing the boundary if execution is slow)
setInterval(checkAndRunSchedules, 60000);

// ─── STATS FEATURE ───────────────────────────────────────────────────────────

// POST /api/stats/start
app.post('/api/stats/start', async (req, res) => {
  const { profileIds } = req.body;
  if (!Array.isArray(profileIds) || profileIds.length === 0) {
    return res.status(400).json({ error: 'profileIds required' });
  }

  const profiles = profileIds
    .map(id => db.prepare('SELECT * FROM profiles WHERE id = ?').get(id))
    .filter(Boolean);

  if (profiles.length === 0) {
    return res.status(400).json({ error: 'No valid profiles found' });
  }

  const jobId = createJob(profileIds);
  res.json({ jobId });

  // Run in background — 2 profiles at a time
  (async () => {
    const BATCH = 2;
    const ctx = {
      PROFILES_DIR,
      pushEvent,
      appendResult,
      setProfileFollowers,
      markProfileDone,
      markError,
      isAborted,
      applyProfileFingerprint,
      injectProfileCookies,
      parseProxy
    };
    for (let i = 0; i < profiles.length; i += BATCH) {
      if (isAborted(jobId)) break;
      const batch = profiles.slice(i, i + BATCH);
      await Promise.allSettled(
        batch.map(profile => runStatsForProfile(profile, jobId, ctx))
      );
    }
    markAllDone(jobId);
  })().catch(err => console.error('[Stats] runAll error:', err));
});

// GET /api/stats/stream/:jobId — SSE
app.get('/api/stats/stream/:jobId', (req, res) => {
  const { jobId } = req.params;
  const job = getJob(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  if (job.status === 'done' || job.status === 'cancelled') {
    res.write(`data: ${JSON.stringify({ type: 'all_done' })}\n\n`);
    res.end();
    return;
  }

  addClient(jobId, res);

  // Heartbeat every 20s to keep SSE connection alive through proxies/timeouts
  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { clearInterval(heartbeat); }
  }, 20000);

  req.on('close', () => {
    clearInterval(heartbeat);
    removeClient(jobId, res);
  });
});

// GET /api/stats/status/:jobId — simple status check for polling fallback
app.get('/api/stats/status/:jobId', (req, res) => {
  const job = getJob(req.params.jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json({ status: job.status, resultCount: [...job.results.values()].reduce((s, v) => s + v.length, 0) });
});

// GET /api/stats/download/:jobId
app.get('/api/stats/download/:jobId', async (req, res) => {
  const { jobId } = req.params;
  const job = getJob(jobId);
  if (!job) return res.status(404).json({ error: 'Job not found' });

  try {
    const profileNames = new Map();
    for (const pid of job.profileIds) {
      const p = db.prepare('SELECT name FROM profiles WHERE id = ?').get(pid);
      if (p) profileNames.set(pid, p.name);
    }
    const buffer = await getExcelBuffer(jobId, profileNames);
    const date = new Date().toISOString().split('T')[0];
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="tiktok_stats_${date}.xlsx"`);
    res.send(buffer);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /api/stats/cancel/:jobId
app.delete('/api/stats/cancel/:jobId', (req, res) => {
  cancelJob(req.params.jobId);
  res.json({ ok: true });
});

app.listen(PORT, () => console.log(`Backend running on http://localhost:${PORT}`));
