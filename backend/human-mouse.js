// Moves the mouse along a short curve before a click, instead of jumping straight to the
// target. Covers Locator.click() and ElementHandle.click() (the upload flow uses handles).
// Only contexts passed to enableHumanMouse() are affected; every other profile keeps the
// stock click. Best effort: a failed move never blocks the click.

const enabled = new WeakSet();
const lastPosition = new WeakMap();
const patched = new WeakSet();

/** Points from `from` to `to` on a bent path (last point is exactly `to`). */
export function mousePath(from, to, random = Math.random) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const distance = Math.hypot(dx, dy);
    const steps = Math.max(6, Math.min(28, Math.round(distance / 28)));
    const bend = (random() - 0.5) * 0.3;
    const control = { x: from.x + dx / 2 - dy * bend, y: from.y + dy / 2 + dx * bend };
    const points = [];
    for (let i = 1; i <= steps; i++) {
        const linear = i / steps;
        const t = linear * linear * (3 - 2 * linear); // slow start, slow finish
        points.push({
            x: (1 - t) ** 2 * from.x + 2 * (1 - t) * t * control.x + t ** 2 * to.x,
            y: (1 - t) ** 2 * from.y + 2 * (1 - t) * t * control.y + t ** 2 * to.y
        });
    }
    return points;
}

/** `target` is a Locator or an ElementHandle: both have the three methods used here. */
async function moveTo(target, page) {
    if (!(await target.isVisible())) return;
    await target.scrollIntoViewIfNeeded({ timeout: 1500 });
    const box = await target.boundingBox();
    if (!box) return;
    // Not the exact centre every time.
    const to = {
        x: box.x + box.width * (0.35 + Math.random() * 0.3),
        y: box.y + box.height * (0.35 + Math.random() * 0.3)
    };
    const from = lastPosition.get(page) || { x: 80 + Math.random() * 300, y: 80 + Math.random() * 200 };
    for (const p of mousePath(from, to)) {
        await page.mouse.move(p.x, p.y);
        await new Promise((r) => setTimeout(r, 6 + Math.random() * 10));
    }
    lastPosition.set(page, to);
    return to;
}

/** Wrap proto.click so the mouse travels to the element first. `pageOf` finds the element's page. */
function patchClick(proto, pageOf) {
    if (patched.has(proto)) return;
    patched.add(proto);
    const click = proto.click;
    proto.click = async function (options) {
        let position;
        try {
            const page = await pageOf(this);
            if (page && enabled.has(page.context()) && !options?.trial) {
                const to = await moveTo(this, page);
                // Click where the mouse stopped, unless the caller chose a position.
                if (to && !options?.position) {
                    const box = await this.boundingBox();
                    if (box) position = { x: to.x - box.x, y: to.y - box.y };
                }
            }
        } catch { /* fall back to the stock click */ }
        return click.call(this, position ? { ...options, position } : options);
    };
}

export function enableHumanMouse(context) {
    enabled.add(context);
    const patch = (page) => {
        patchClick(Object.getPrototypeOf(page.locator('html')), (locator) => locator.page());
        // An ElementHandle prototype is only reachable through a live handle.
        const patchHandles = async () => {
            const handle = await page.$('html').catch(() => null);
            if (!handle) return;
            patchClick(Object.getPrototypeOf(handle), async (h) => (await h.ownerFrame())?.page());
            await handle.dispose().catch(() => {});
        };
        patchHandles();
        page.once('domcontentloaded', patchHandles);
    };
    context.pages().forEach(patch);
    context.on('page', patch);
}
