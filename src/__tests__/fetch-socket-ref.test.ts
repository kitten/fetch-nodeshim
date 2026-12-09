import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import http from 'node:http';
import net, { Socket } from 'node:net';
import * as zlib from 'node:zlib';

import { fetch } from '../fetch';

const hasRef = (socket: Socket) => Boolean((socket as any)._handle?.hasRef?.());

const activeSockets = () =>
  Object.values(http.globalAgent.sockets).flat() as Socket[];

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(r => (resolve = r));
  return { promise, resolve };
};

const compress = (encoding: 'br' | 'gzip' | 'deflate', data: string) =>
  encoding === 'br'
    ? zlib.brotliCompressSync(data)
    : encoding === 'gzip'
      ? zlib.gzipSync(data)
      : zlib.deflateSync(data);

describe('fetch socket ref lifetime', () => {
  const originalAgent = http.globalAgent;
  const cleanups: Array<() => Promise<void>> = [];

  const listen = async (server: http.Server | net.Server) => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(async () => {
      if ('closeAllConnections' in server) server.closeAllConnections();
      await new Promise<void>(r => server.close(() => r()));
    });
    return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  };

  beforeEach(() => {
    http.globalAgent = new http.Agent({ keepAlive: true });
    for (const key of [
      'HTTP_PROXY',
      'HTTPS_PROXY',
      'http_proxy',
      'https_proxy',
      'NO_PROXY',
      'no_proxy',
    ]) {
      vi.stubEnv(key, '');
    }
  });

  afterEach(async () => {
    http.globalAgent.destroy();
    http.globalAgent = originalAgent;
    while (cleanups.length) await cleanups.pop()!();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it.each([
    ['br', 'queued'],
    ['gzip', 'queued'],
    ['deflate', 'queued'],
    ['br', 'idle'],
    ['gzip', 'idle'],
    ['deflate', 'idle'],
  ] as const)(
    'keeps reused %s socket reffed across %s handoff',
    async (encoding, handoff) => {
      if (handoff === 'queued') {
        http.globalAgent.destroy();
        http.globalAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      }
      const compressed = compress(encoding, 'hello');
      const send1 = deferred();
      const req2Arrived = deferred();
      const release2 = deferred();

      const url = await listen(
        http.createServer(async (req, res) => {
          if (req.url === '/1') {
            res.writeHead(200, { 'Content-Encoding': encoding });
            res.flushHeaders();
            await send1.promise;
            if (!res.destroyed) res.end(compressed);
            return;
          }
          req2Arrived.resolve();
          await release2.promise;
          if (!res.destroyed) res.end('ok');
        })
      );

      const res1 = await fetch(`${url}/1`);
      const [socket] = activeSockets();
      const t1 = res1.text();
      let p2: Promise<Response>;

      if (handoff === 'queued') {
        p2 = fetch(`${url}/2`);
        send1.resolve();
      } else {
        const freed = once(socket, 'free');
        send1.resolve();
        await freed;
        p2 = fetch(`${url}/2`);
      }
      p2.catch(() => {});

      try {
        await req2Arrived.promise;
        expect(await t1).toBe('hello');
        await new Promise(r => setImmediate(r));
        expect(socket.destroyed).toBe(false);
        expect(hasRef(socket)).toBe(true);
      } finally {
        release2.resolve();
      }
      expect(await (await p2).text()).toBe('ok');
    }
  );

  it.each(['gzip', 'empty'] as const)(
    'releases unread %s socket to a queued request and keeps it reffed',
    async kind => {
      http.globalAgent.destroy();
      http.globalAgent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      const compressed = zlib.gzipSync('hello');
      const req2Arrived = deferred();
      const release2 = deferred();

      const url = await listen(
        http.createServer(async (req, res) => {
          if (req.url === '/1') {
            res.writeHead(
              200,
              kind === 'gzip'
                ? {
                    'Content-Encoding': 'gzip',
                    'Content-Length': String(compressed.length),
                  }
                : { 'Content-Length': '0' }
            );
            res.end(kind === 'gzip' ? compressed : undefined);
            return;
          }
          req2Arrived.resolve();
          await release2.promise;
          if (!res.destroyed) res.end('ok');
        })
      );

      const p1 = fetch(`${url}/1`);
      const p2 = fetch(`${url}/2`);
      p2.catch(() => {});
      let res1: Response;
      try {
        res1 = await p1;
        expect(res1.ok).toBe(true);
        await req2Arrived.promise;
        const [socket] = activeSockets();
        expect(hasRef(socket)).toBe(true);
      } finally {
        release2.resolve();
      }
      expect(await (await p2).text()).toBe('ok');
      expect(await res1.text()).toBe(kind === 'gzip' ? 'hello' : '');
    }
  );

  it.each(['plain', 'gzip'] as const)(
    'refs slow %s response only while reading',
    async kind => {
      const release = deferred();
      const url = await listen(
        http.createServer(async (_req, res) => {
          res.writeHead(
            200,
            kind === 'gzip' ? { 'Content-Encoding': 'gzip' } : undefined
          );
          res.flushHeaders();
          await release.promise;
          if (!res.destroyed) {
            res.end(kind === 'gzip' ? zlib.gzipSync('hello') : 'hello');
          }
        })
      );

      const res = await fetch(url);
      const [socket] = activeSockets();
      expect(hasRef(socket)).toBe(false);

      const t = res.text();
      await new Promise(r => setImmediate(r));
      expect(hasRef(socket)).toBe(true);

      release.resolve();
      expect(await t).toBe('hello');
      await new Promise(r => setImmediate(r));
      expect(hasRef(socket)).toBe(false);
    }
  );

  it('unrefs a Connection: close socket at body end', async () => {
    const sendBody = deferred();
    const peers = new Set<net.Socket>();
    const url = await listen(
      net.createServer(peer => {
        peers.add(peer);
        peer.once('data', () => {
          peer.write(
            'HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\n'
          );
          void sendBody.promise.then(() => !peer.destroyed && peer.write('ok'));
        });
      })
    );

    try {
      const res = await fetch(url);
      const [socket] = activeSockets();
      const unref = vi.spyOn(socket, 'unref');
      const t = res.text();
      await new Promise(r => setImmediate(r));
      expect(hasRef(socket)).toBe(true);

      sendBody.resolve();
      expect(await t).toBe('ok');
      expect(unref).toHaveBeenCalledTimes(1);
      expect(hasRef(socket)).toBe(false);
    } finally {
      for (const peer of peers) peer.destroy();
    }
  });

  it.each(['plain', 'gzip'] as const)(
    'exposes %s response body as a byte stream with isolated Uint8Array chunks',
    async kind => {
      const url = await listen(
        http.createServer((_req, res) => {
          res.writeHead(
            200,
            kind === 'gzip' ? { 'Content-Encoding': 'gzip' } : undefined
          );
          res.end(
            kind === 'gzip' ? zlib.gzipSync('hello world') : 'hello world'
          );
        })
      );

      const byobRes = await fetch(url);
      const byobReader = byobRes.body!.getReader({ mode: 'byob' });
      const parts: Uint8Array[] = [];
      for (;;) {
        const { value, done } = await byobReader.read(new Uint8Array(64));
        if (value?.byteLength) parts.push(value);
        if (done) break;
      }
      expect(Buffer.concat(parts).toString()).toBe('hello world');

      const defaultRes = await fetch(url);
      const reader = defaultRes.body!.getReader();
      const { value } = await reader.read();
      expect(value).toBeInstanceOf(Uint8Array);
      expect(Buffer.isBuffer(value)).toBe(false);
      expect(value!.buffer.byteLength).toBe(value!.byteLength);
      await reader.cancel();
    }
  );
});
