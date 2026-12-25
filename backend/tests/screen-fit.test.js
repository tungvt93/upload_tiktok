import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { computeScale, computeBounds } from '../screen-fit.js';
import { launchProfileBrowser } from '../browser-launch.js';

const screen = (width, height, scale = 1) => ({ x: 0, y: 0, width, height, scale });

test('computeScale: large screens untouched, small ones zoomed out', () => {
    assert.equal(computeScale(null), null);
    assert.equal(computeScale(screen(1920, 1040)), null);
    assert.equal(computeScale(screen(1024, 728)), 0.73);
    assert.equal(computeScale(screen(1366, 728)), 0.91);
    assert.equal(computeScale(screen(1920, 1020, 1.5)), 1.27);
    assert.equal(computeScale(screen(400, 300)), 0.5);
});

test('computeBounds: window ends up inside a small screen', () => {
    const next = computeBounds({ left: 22, top: 10, width: 1050, height: 900, windowState: 'normal' }, screen(1024, 728), 0.73);
    assert.deepEqual(next, { left: 2, top: 10, width: 1400, height: 900 });
});

test('computeBounds: maximized and second-monitor windows are not moved', () => {
    const b = { left: 2000, top: 10, width: 1500, height: 900, windowState: 'normal' };
    assert.equal(computeBounds(b, screen(1920, 1040), null), null);
    assert.equal(computeBounds({ ...b, left: 0, windowState: 'maximized' }, screen(1024, 728), 0.73), null);
});

test('launchProfileBrowser passes the scale to Chrome only on a small screen', async (t) => {
    const { chromium } = await import('patchright');
    const launch = t.mock.method(chromium, 'launchPersistentContext', async () => new EventEmitter());
    await launchProfileBrowser('dir', {}, {}, { getArea: async () => screen(1024, 728) });
    await launchProfileBrowser('dir', {}, {}, { getArea: async () => screen(1920, 1040) });
    assert.deepEqual(launch.mock.calls[0].arguments[1].args, ['--force-device-scale-factor=0.73']);
    assert.equal(launch.mock.calls[1].arguments[1].args, undefined);
});
