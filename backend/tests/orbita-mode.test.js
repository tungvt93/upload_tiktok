import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    isSsmaMode, normalizeBrowserMode, findOrbita, createIdentity, prepareOrbita,
    needsCookieSeed, markCookiesSeeded, orbitaDataDir, findFontMask, writeFontMaskConfig, writeProxyPreference
} from '../orbita-mode.js';
import { mousePath } from '../human-mouse.js';

const GEO = { ip: '203.0.113.7', timezone: 'America/New_York', latitude: 40.7, longitude: -74, country: 'US' };

function setup(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbita-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const core = path.join(root, 'orbita-browser-146');
    fs.mkdirSync(path.join(core, '146.0.7680.165'), { recursive: true });
    const deps = { executablePath: path.join(core, 'chrome.exe'), screen: { width: 1920, height: 1080, scale: 1 }, fetch: async () => GEO };
    const dir = path.join(root, 'profile');
    const prefs = () => JSON.parse(fs.readFileSync(path.join(orbitaDataDir(dir), 'Default', 'Preferences'), 'utf8'));
    return { dir, deps, prefs };
}

test('only an explicit ssma value turns the mode on', () => {
    for (const p of [null, {}, { browser_mode: null }, { browser_mode: 'default' }]) assert.equal(isSsmaMode(p), false);
    assert.equal(isSsmaMode({ browser_mode: 'ssma' }), true);
    assert.equal(normalizeBrowserMode('other'), null);
});

test('findOrbita picks the newest core and throws when there is none', () => {
    const k = (name) => ({ name, executable: name });
    assert.equal(findOrbita([k('orbita-browser-99'), k('orbita-browser-146'), k('playwright-chromium-147')]), 'orbita-browser-146');
    assert.throws(() => findOrbita([k('playwright-chromium-147')]), /Orbita/);
});

test('identity is stable across launches and browser preferences are kept', async (t) => {
    const { dir, deps, prefs } = setup(t);
    await prepareOrbita(dir, { name: 'a' }, null, deps);
    const first = prefs();
    const file = path.join(orbitaDataDir(dir), 'Default', 'Preferences');
    fs.writeFileSync(file, JSON.stringify({ ...first, browser: { kept: 1 } }));
    await prepareOrbita(dir, { name: 'a' }, null, deps);
    assert.deepEqual(prefs().gologin, first.gologin);
    assert.equal(prefs().browser.kept, 1);
    assert.notDeepEqual(createIdentity(), createIdentity());
});

test('each profile reports its own card, screen, fonts and media devices', async (t) => {
    const { dir, deps, prefs } = setup(t);
    await prepareOrbita(dir, { name: 'a' }, null, { ...deps, nvidia: true });
    const g = prefs().gologin;
    const identity = JSON.parse(fs.readFileSync(path.join(orbitaDataDir(dir), 'orbita_fp.json'), 'utf8'));
    assert.equal(g.webgl.metadata.renderer, `ANGLE (NVIDIA, NVIDIA GeForce ${identity.gpu} Direct3D11 vs_5_0 ps_5_0, D3D11)`);
    assert.equal(g.webglParams.supportedFunctions.length, 88);
    assert.deepEqual([g.screen.width, g.screen.height], [identity.screen.width, identity.screen.height]);
    assert.equal(g.navigator.resolution, `${identity.screen.width}x${identity.screen.height}`);
    assert.ok(identity.screen.width >= 1920 && identity.screen.height >= 1080);
    assert.ok(g.fonts.families.includes('Arial') && identity.fonts.every((f) => g.fonts.families.includes(f)));
    assert.equal(g.mediaDevices.uid, identity.media.uid);
    assert.equal(g.client_rects_noise_enable, false);
    assert.ok(!('webGL' in g));
});

test('the card stays real on a machine without NVIDIA, and a larger real screen wins', async (t) => {
    const { dir, deps, prefs } = setup(t);
    await prepareOrbita(dir, { name: 'a' }, null, { ...deps, nvidia: false, screen: { width: 3840, height: 2160, scale: 1 } });
    const g = prefs().gologin;
    assert.ok(!('webgl' in g) && !('webglParams' in g) && !('webGpu' in g));
    assert.deepEqual([g.screen.width, g.screen.height], [3840, 2160]);
});

test('an identity saved by an older version keeps its values and gains the new fields', async (t) => {
    const { dir, deps, prefs } = setup(t);
    const file = path.join(orbitaDataDir(dir), 'orbita_fp.json');
    const old = { cores: 6, memory: 4, canvasNoise: 0.5, webglNoise: 20, rectNoise: 3, audioNoise: 2e-7 };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(old));
    await prepareOrbita(dir, { name: 'a' }, null, { ...deps, nvidia: true });
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.cores, 6);
    assert.equal(saved.canvasNoise, 0.5);
    assert.ok(saved.gpu && saved.screen && saved.media.uid);
    assert.equal(prefs().gologin.hardwareConcurrency, 6);
    const first = prefs().gologin;
    await prepareOrbita(dir, { name: 'a' }, null, { ...deps, nvidia: true });
    assert.deepEqual(prefs().gologin, first);
});

test('with a proxy: timezone follows the exit, and no WebRTC switch is added', async (t) => {
    const { dir, deps, prefs } = setup(t);
    const { args } = await prepareOrbita(dir, { name: 'a' }, { server: 'http://1.2.3.4:80', username: 'u', password: 'p' }, deps);
    const g = prefs().gologin;
    assert.equal(g.timezone.id, 'America/New_York');
    assert.deepEqual(g.geolocation, { fillBasedOnIp: true, latitude: 40.7, longitude: -74 });
    assert.deepEqual([g.proxy.mode, g.proxy.host, g.proxy.port, g.proxy.username], ['http', '1.2.3.4', '80', 'u']);
    assert.deepEqual(args, ['--lang=en-US']);
    await prepareOrbita(dir, { name: 'a' }, null, deps);
    assert.equal(prefs().gologin.proxy.mode, 'none');
});

test('the config carries the fields SSMATool writes', async (t) => {
    const { dir, deps, prefs } = setup(t);
    await prepareOrbita(dir, { name: 'a' }, null, deps);
    const g = prefs().gologin;
    assert.deepEqual(g.userAgentMetadata.brands, [
        { brand: 'Not.A/Brand', version: '24' }, { brand: 'Chromium', version: '146' }, { brand: 'Google Chrome', version: '146' }
    ]);
    assert.equal(g.userAgentMetadata.fullVersionList[2].version, '146.0.7680.165');
    assert.ok(!Number.isInteger(g.mobile.device_scale_factor));
    assert.equal(g.profile.default_content_setting_values.sound, 2);
    assert.equal(prefs().profile.default_content_setting_values.sound, 2);
    assert.equal(prefs().browser.window_placement.right, 1245);
});

test('cookies are seeded once, and again when they change', async (t) => {
    const { dir, deps } = setup(t);
    const { dataDir } = await prepareOrbita(dir, { name: 'a' }, null, deps);
    const profile = { cookies: 'a=1' };
    assert.equal(needsCookieSeed(dataDir, { cookies: '' }), false);
    assert.equal(needsCookieSeed(dataDir, profile), true);
    markCookiesSeeded(dataDir, profile);
    assert.equal(needsCookieSeed(dataDir, profile), false);
    assert.equal(needsCookieSeed(dataDir, { cookies: 'a=2' }), true);
});

test('font masking: files are found only as a pair, and the config lists the profile fonts', async (t) => {
    const { dir, deps } = setup(t);
    const { dataDir, fonts } = await prepareOrbita(dir, { name: 'a' }, null, deps);
    const tools = path.join(dir, 'font_native');
    fs.mkdirSync(tools);
    fs.writeFileSync(path.join(tools, 'fontmask.dll'), '');
    assert.equal(findFontMask([undefined, tools]), null);
    fs.writeFileSync(path.join(tools, 'fontmask_launch.exe'), '');
    assert.equal(findFontMask([undefined, tools]).dll, path.join(tools, 'fontmask.dll'));
    const lines = fs.readFileSync(writeFontMaskConfig(dataDir, fonts), 'utf8').trim().split('\n');
    assert.ok(lines.includes('allow=Arial') && lines.length === fonts.length && fonts.length >= 70);
});

test('the stored proxy setting always matches the launch, so a stale one cannot be used', async (t) => {
    const { dir, deps, prefs } = setup(t);
    const { dataDir } = await prepareOrbita(dir, { name: 'a' }, null, deps);
    const file = path.join(dataDir, 'Default', 'Preferences');
    fs.writeFileSync(file, JSON.stringify({ ...prefs(), proxy: { mode: 'fixed_servers', server: 'http://127.0.0.1:1' } }));
    writeProxyPreference(dataDir, 'http://127.0.0.1:5555');
    assert.equal(prefs().proxy.server, 'http://127.0.0.1:5555');
    assert.ok(prefs().gologin);
    writeProxyPreference(dataDir, undefined);
    assert.ok(!('proxy' in prefs()));
});

test('mousePath ends exactly on the target', () => {
    const path = mousePath({ x: 0, y: 0 }, { x: 300, y: 120 });
    assert.ok(path.length >= 6);
    assert.deepEqual(path.at(-1), { x: 300, y: 120 });
});
