import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { needsForwarder, startProxyForwarder } from '../proxy-forwarder.js';

const WANT = `Basic ${Buffer.from('u:p').toString('base64')}`;
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));

async function withForwarder(password, run) {
    const proxy = http.createServer((req, res) => {
        if (req.headers['proxy-authorization'] !== WANT) return res.writeHead(407).end();
        res.end(`got ${req.url}`);
    });
    proxy.on('connect', (req, s) => {
        if (req.headers['proxy-authorization'] !== WANT) return s.end('HTTP/1.1 407 Auth\r\nContent-Length: 0\r\n\r\n');
        s.write('HTTP/1.1 200 OK\r\n\r\n');
        s.pipe(s); // echo
    });
    const port = await listen(proxy);
    const fwd = await startProxyForwarder({ server: `http://127.0.0.1:${port}`, username: 'u', password });
    try {
        await run(Number(new URL(fwd.server).port));
    } finally {
        fwd.close();
        proxy.close();
        proxy.closeAllConnections();
    }
}

const plainGet = (port) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: 'http://site.test/a', agent: false }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; }).on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
});

const connect = (port) => new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write('CONNECT site.test:443 HTTP/1.1\r\nHost: site.test:443\r\n\r\n'));
    s.once('data', (d) => resolve({ socket: s, line: d.toString().split('\r\n')[0] })).on('error', reject);
});

test('needsForwarder: only http proxies with a username', () => {
    assert.equal(needsForwarder({ server: 'http://h:1', username: 'u' }), true);
    assert.equal(needsForwarder({ server: 'http://h:1' }), false);
    assert.equal(needsForwarder({ server: 'socks5://h:1', username: 'u' }), false);
    assert.equal(needsForwarder(undefined), false);
});

test('adds credentials to plain requests and tunnels', () => withForwarder('p', async (port) => {
    assert.deepEqual(await plainGet(port), { status: 200, body: 'got http://site.test/a' });
    const { socket, line } = await connect(port);
    assert.match(line, / 200 /);
    const echoed = new Promise((r) => socket.once('data', (d) => r(d.toString())));
    socket.write('ping');
    assert.equal(await echoed, 'ping');
    socket.destroy();
}));

test('wrong password becomes 502, never a 407', () => withForwarder('bad', async (port) => {
    assert.equal((await plainGet(port)).status, 502);
    const { socket, line } = await connect(port);
    assert.match(line, / 502 /);
    socket.destroy();
}));
