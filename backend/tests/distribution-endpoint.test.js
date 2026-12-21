// The distribution endpoint lives inline in server.js, which cannot be imported (it
// starts a listening server and opens the database). Lift the handler out of the source
// and run it with app/db/fs injected, so the failure modes that cost us real debugging
// time — Windows' UNKNOWN scandir error, a drive that stops answering, a destination
// folder that cannot be created — stay covered.

import test from 'node:test';
import assert from 'node:assert/strict';
import realFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.js');

const endpointSource = () => {
    const lines = realFs.readFileSync(SERVER, 'utf8').split('\n');
    const start = lines.findIndex(l => l.startsWith("app.post('/api/distribution/distribute'"));
    assert.notEqual(start, -1, 'distribute endpoint not found in server.js');
    const end = lines.findIndex((l, i) => i > start && l === '});');
    assert.notEqual(end, -1, 'end of distribute endpoint not found');
    return lines.slice(start, end + 1).join('\n');
};

const SRC = endpointSource();

// Windows reports an enumeration the OS cannot translate as UNKNOWN / errno -4094.
const unknown = (p, syscall) => Object.assign(
    new Error(`UNKNOWN: unknown error, ${syscall} '${p}'`),
    { code: 'UNKNOWN', errno: -4094, syscall, path: p }
);
const never = () => new Promise(() => { }); // a call that never answers, like a stalled drive

/** Real fs, with individual fs.promises calls overridden. */
const wrap = (overrides = {}) => ({
    ...realFs,
    constants: realFs.constants,
    promises: { ...realFs.promises, ...overrides }
});

/** Source tree: three folders, four videos; two profiles with their own destinations. */
const makeTree = () => {
    const root = realFs.mkdtempSync(path.join(os.tmpdir(), 'distribution-'));
    const src = path.join(root, 'src');
    for (const d of ['Tips 1', 'Tips 2', 'Tips 3']) realFs.mkdirSync(path.join(src, d), { recursive: true });
    realFs.writeFileSync(path.join(src, 'Tips 1', 'a.mp4'), 'A');
    realFs.writeFileSync(path.join(src, 'Tips 1', 'b.mp4'), 'B');
    realFs.writeFileSync(path.join(src, 'Tips 2', 'c.mp4'), 'C');
    realFs.writeFileSync(path.join(src, 'Tips 3', 'd.mp4'), 'D');
    return {
        root,
        src,
        uploads: path.join(root, 'uploads'),
        profiles: ['p1', 'p2'].map((name, i) => ({
            profile_id: i + 1, profile_name: name, video_folder: path.join(root, 'dest', name)
        }))
    };
};

const distribute = async (fsImpl, tree, videosPerProfile) => {
    let handler;
    const app = { post: (_route, h) => { handler = h; } };
    const db = { prepare: () => ({ all: () => tree.profiles }) };
    new Function('app', 'db', 'fs', 'path', 'UPLOADS_DIR', SRC)(app, db, fsImpl, path, tree.uploads);

    let status = 200;
    let payload;
    const res = { status(s) { status = s; return this; }, json(p) { payload = p; } };
    await handler({ body: { groupId: 'all', sourceFolder: tree.src, videosPerProfile } }, res);
    return { status, payload, counts: Object.fromEntries((payload.profiles || []).map(p => [p.profileName, p.count])) };
};

const withTree = async (fn) => {
    const tree = makeTree();
    const quiet = { log: console.log, warn: console.warn, error: console.error };
    Object.assign(console, { log: () => { }, warn: () => { }, error: () => { } });
    try {
        await fn(tree);
    } finally {
        Object.assign(console, quiet);
        realFs.rmSync(tree.root, { recursive: true, force: true });
    }
};

test('a healthy tree distributes every video and reports no failures', () => withTree(async (tree) => {
    const { status, payload } = await distribute(wrap(), tree, 2);
    assert.equal(status, 200);
    assert.equal(payload.totalDistributed, 4);
    assert.equal(payload.missing, 0);
    assert.deepEqual(payload.unreadableFolders, []);
    assert.deepEqual(payload.failedVideos, []);
    assert.deepEqual(payload.failedProfiles, []);
}));

test('readdir failing with UNKNOWN is retried through opendir', () => withTree(async (tree) => {
    // On Windows readdir enumerates with NtQueryDirectoryFile and opendir with
    // FindFirstFile; drivers and filesystem filters exist that break only the former.
    const bad = path.join(tree.src, 'Tips 1');
    const fsImpl = wrap({
        readdir: async (p, o) => {
            if (p === bad) throw unknown(p, 'scandir');
            return realFs.promises.readdir(p, o);
        }
    });
    const { payload } = await distribute(fsImpl, tree, 2);
    assert.equal(payload.totalDistributed, 4, 'the recovered folder still yields its videos');
    assert.deepEqual(payload.unreadableFolders, []);
}));

test('a folder neither call can read is skipped, and the rest still distribute', () => withTree(async (tree) => {
    const bad = path.join(tree.src, 'Tips 1');
    const fsImpl = wrap({
        readdir: async (p, o) => {
            if (p === bad) throw unknown(p, 'scandir');
            return realFs.promises.readdir(p, o);
        },
        opendir: async (p) => {
            if (p === bad) throw unknown(p, 'scandir');
            return realFs.promises.opendir(p);
        }
    });
    const { payload } = await distribute(fsImpl, tree, 1);
    assert.equal(payload.totalDistributed, 2);
    assert.equal(payload.unreadableFolders.length, 1);
    assert.equal(payload.unreadableFolders[0].folder, bad);
    // The original readdir error, not whatever the fallback happened to throw.
    assert.equal(payload.unreadableFolders[0].code, 'UNKNOWN');
}));

test('a folder that never answers times out instead of freezing the run', () => withTree(async (tree) => {
    process.env.DISTRIBUTION_SCAN_TIMEOUT_MS = '300';
    try {
        const stalled = path.join(tree.src, 'Tips 1');
        const fsImpl = wrap({
            readdir: async (p, o) => (p === stalled ? never() : realFs.promises.readdir(p, o)),
            opendir: async (p) => (p === stalled ? never() : realFs.promises.opendir(p))
        });
        const started = Date.now();
        const { payload } = await distribute(fsImpl, tree, 1);
        assert.ok(Date.now() - started < 5000, 'the run must end shortly after the timeout');
        assert.equal(payload.unreadableFolders.length, 1);
        assert.equal(payload.unreadableFolders[0].code, 'ETIMEDOUT');
        assert.equal(payload.totalDistributed, 2, 'the healthy folders are unaffected');
    } finally {
        delete process.env.DISTRIBUTION_SCAN_TIMEOUT_MS;
    }
}));

test('a destination folder that cannot be created drops only that profile', () => withTree(async (tree) => {
    const badDest = path.join(tree.root, 'dest', 'p1');
    const fsImpl = wrap({
        mkdir: async (p, o) => {
            if (p === badDest) throw unknown(p, 'mkdir');
            return realFs.promises.mkdir(p, o);
        }
    });
    const { payload, counts } = await distribute(fsImpl, tree, 2);
    assert.equal(counts.p1, 0);
    assert.equal(counts.p2, 2, 'the other profile still gets its full quota');
    assert.equal(payload.failedProfiles.length, 1, 'reported once, not once per video');
    assert.equal(payload.failedProfiles[0].profileName, 'p1');
    assert.equal(payload.failedProfiles[0].code, 'UNKNOWN');
    assert.equal(payload.missing, 2);
}));

test('when nothing can be read the 400 names the folder and its error code', () => withTree(async (tree) => {
    const fsImpl = wrap({
        readdir: async (p) => { throw unknown(p, 'scandir'); },
        opendir: async (p) => { throw unknown(p, 'scandir'); }
    });
    const { status, payload } = await distribute(fsImpl, tree, 1);
    assert.equal(status, 400);
    assert.match(payload.error, /UNKNOWN/);
    assert.match(payload.error, /Tips|src/);
    assert.equal(payload.unreadableFolders.length, 1);
}));
