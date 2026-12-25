import test from 'node:test';
import assert from 'node:assert/strict';
import { fitScale, fitBounds } from '../screen-fit.js';

const standard = { width: 1400, height: 1080 };
const screen = (width, height, scale = 1) => ({ x: 0, y: 0, width, height, scale });

test('fitScale: large screens keep the normal scale, small ones zoom out', () => {
    assert.equal(fitScale(null, standard), 1);
    assert.equal(fitScale(screen(1920, 1040), standard), 1);
    assert.equal(fitScale(screen(1920, 1020, 1.5), standard), 1);
    assert.equal(fitScale(screen(1024, 728), standard), 0.73);
    assert.equal(fitScale(screen(1366, 728, 1.25), standard), 0.91);
    assert.equal(fitScale(screen(400, 300), standard), 0.5);
});

test('fitBounds: the window ends up inside a small screen', () => {
    assert.deepEqual(fitBounds({ left: 22, top: 10 }, standard, screen(1024, 728), 0.73),
        { width: 1400, height: 997, left: 2, top: 0 });
});

test('fitBounds: standard size only, when the screen is unknown or it is a second monitor', () => {
    assert.deepEqual(fitBounds({ left: 22, top: 10 }, standard, null), standard);
    assert.deepEqual(fitBounds({ left: 2000, top: 10 }, standard, screen(1920, 1040)), standard);
});
