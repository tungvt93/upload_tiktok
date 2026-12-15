// Local forwarder for an HTTP proxy that needs a username and password.
//
// Chrome sends background requests before the automation driver can answer the proxy's
// 407, which pops up the native "Sign in" dialog and fails the first page load.
// Chrome talks to this unauthenticated 127.0.0.1 port instead, and the forwarder adds
// the credentials. It never connects directly: if the proxy is down, requests fail.

import http from 'node:http';
import net from 'node:net';

const CONNECT_TIMEOUT_MS = 30000;

/** Only plain-HTTP proxies with credentials need forwarding. */
export function needsForwarder(proxy) {
    return Boolean(proxy?.username) && /^http:\/\//i.test(proxy.server || '');
}

/** Start a forwarder for { server, username, password }. Returns { server, close }. */
export async function startProxyForwarder(proxy) {
    const upstream = new URL(proxy.server);
    const host = upstream.hostname;
    const port = Number(upstream.port) || 80;
    const auth = `Basic ${Buffer.from(`${proxy.username}:${proxy.password ?? ''}`).toString('base64')}`;
    const sockets = new Set();
    const track = (socket) => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
    };

    const server = http.createServer((req, res) => {
        const headers = { ...req.headers, 'proxy-authorization': auth };
        delete headers['proxy-connection'];
        const forward = http.request({ host, port, method: req.method, path: req.url, headers, agent: false }, (reply) => {
            // Never pass a 407 on: it would bring the dialog back.
            if (reply.statusCode === 407) {
                reply.resume();
                res.writeHead(502).end();
                return;
            }
            res.writeHead(reply.statusCode, reply.rawHeaders);
            reply.on('error', () => res.destroy());
            reply.pipe(res);
        });
        forward.on('socket', track);
        forward.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
        res.on('close', () => forward.destroy());
        req.pipe(forward);
    });

    server.on('connect', (req, client, head) => {
        const forward = http.request({
            host, port, method: 'CONNECT', path: req.url, agent: false,
            headers: { host: req.url, 'proxy-authorization': auth }
        });
        const fail = () => { if (client.writable) client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n'); };
        forward.on('socket', track);
        forward.setTimeout(CONNECT_TIMEOUT_MS, () => forward.destroy(new Error('proxy timeout')));
        forward.on('error', fail);
        forward.on('response', (reply) => { reply.resume(); fail(); });
        client.on('error', () => forward.destroy());
        client.on('close', () => forward.destroy());
        forward.on('connect', (reply, tunnel, tunnelHead) => {
            tunnel.setTimeout(0);
            tunnel.on('error', () => client.destroy());
            if (reply.statusCode !== 200) {
                tunnel.destroy();
                fail();
                return;
            }
            tunnel.on('close', () => client.destroy());
            client.on('close', () => tunnel.destroy());
            client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (tunnelHead.length) client.write(tunnelHead);
            if (head.length) tunnel.write(head);
            tunnel.pipe(client);
            client.pipe(tunnel);
        });
        forward.end();
    });
    server.on('connection', track);
    server.on('clientError', (err, socket) => socket.destroy());

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    return {
        server: `http://127.0.0.1:${server.address().port}`,
        close: () => {
            server.close();
            for (const socket of sockets) socket.destroy();
        }
    };
}
