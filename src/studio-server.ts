import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect } from './expect.ts';
import { CutConflictError, geist, type ProjectStore } from './project.ts';

const mediaTypes = {
  'capture.mp4': 'video/mp4',
  'capture.png': 'image/png',
  'capture.svg': 'image/svg+xml',
};

async function sendMedia(req: IncomingMessage, res: ServerResponse, path: string, type: string) {
  const { size } = await stat(path);
  const range = req.headers.range;
  const match = /^bytes=(\d*)-(\d*)$/.exec(range ?? '');
  const suffix = !match?.[1] && match?.[2];
  const start = suffix ? Math.max(0, size - Number(suffix)) : Number(match?.[1] || 0);
  const end = !suffix && match?.[2] ? Math.min(Number(match[2]), size - 1) : size - 1;

  if (range && ((!match?.[1] && !suffix) || start > end)) {
    res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
    return;
  }

  res.writeHead(range ? 206 : 200, {
    // Takes are immutable content-addressed pins; letting the browser cache
    // ranges prevents multiple <video> elements from pinning HTTP/1.1 sockets.
    'Cache-Control': 'private, max-age=3600, immutable',
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1,
    ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
  });

  await pipeline(createReadStream(path, { start, end }), res);
}

async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('Cut exceeds 1 MiB');

    chunks.push(chunk);
  }

  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

export async function startStudio(store: ProjectStore, port = 0) {
  const ui = new URL('./studio-ui/', import.meta.url);
  const [jsBuild, cssBuild] = await Promise.all([
    build({
      entryPoints: [fileURLToPath(new URL('main.ts', ui))],
      bundle: true,
      write: false,
      format: 'esm',
      target: 'es2022',
    }),
    build({
      entryPoints: [fileURLToPath(new URL('css/studio.css', ui))],
      bundle: true,
      write: false,
      external: ['/geist.woff2'],
    }),
  ]);
  const jsBundle = jsBuild.outputFiles[0];
  const cssBundle = cssBuild.outputFiles[0];
  expect(jsBundle, 'No studio JS bundle');
  expect(cssBundle, 'No studio CSS bundle');

  const assets = new Map<string, [string, Uint8Array]>([
    ['/', ['text/html; charset=utf-8', await readFile(new URL('index.html', ui))]],
    ['/studio.css', ['text/css', cssBundle.contents]],
    ['/studio.js', ['text/javascript', jsBundle.contents]],
    ['/geist.woff2', ['font/woff2', await readFile(geist)]],
  ]);

  let origin: string;
  function allowedHost(host: string | undefined): boolean {
    if (!host) return false;
    if (`http://${host}` === origin) return true;
    return /^(?:[a-z0-9-]+\.)*localhost(?::\d+)?$/i.test(host);
  }

  function allowedOrigin(requestOrigin: string | undefined, host: string | undefined): boolean {
    if (!requestOrigin) return true;
    if (requestOrigin === origin) return true;
    if (!host || !allowedHost(host)) return false;
    return requestOrigin === `http://${host}` || requestOrigin === `https://${host}`;
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'");
    if (!allowedHost(req.headers.host) || !allowedOrigin(req.headers.origin, req.headers.host)) {
      res.writeHead(403).end();
      return;
    }

    const url = req.url ?? '/';
    if (req.method === 'PUT' && url === '/api/cut') {
      if (!req.headers.origin || !allowedOrigin(req.headers.origin, req.headers.host) || req.headers['content-type'] !== 'application/json') {
        res.writeHead(403).end();
        return;
      }

      try {
        const expected = typeof req.headers['if-match'] === 'string'
          ? req.headers['if-match'].replace(/^"|"$/g, '')
          : undefined;
        const { cut: saved, revision } = await store.save(await body(req), expected);
        res.writeHead(200, {
          'Content-Type': 'application/json',
          ETag: `"${revision}"`,
        }).end(JSON.stringify(saved));
      } catch (error) {
        if (error instanceof CutConflictError) {
          res.writeHead(409, {
            'Content-Type': 'application/json',
            ETag: `"${error.revision}"`,
          }).end(JSON.stringify({ message: error.message, cut: error.current, revision: error.revision }));
          return;
        }
        if (error instanceof Error && 'code' in error) throw error;

        res.writeHead(400).end(error instanceof Error ? error.message : 'Invalid cut');
      }

      return;
    }

    if (req.method !== 'GET') {
      res.writeHead(405).end();
      return;
    }

    if (url === '/api/project') {
      const { project, revision } = await store.reload();
      const etag = `"${revision}"`;
      const ifNoneMatch = typeof req.headers['if-none-match'] === 'string'
        ? req.headers['if-none-match'].replace(/^"|"$/g, '')
        : undefined;
      if (ifNoneMatch === revision) {
        res.writeHead(304, { ETag: etag }).end();
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'application/json',
        ETag: etag,
      }).end(JSON.stringify(project));
      return;
    }

    if (url === '/api/takes') {
      const takes = await store.listTakes();
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(takes));
      return;
    }

    if (url.startsWith('/api/takes/')) {
      try {
        const take = await store.loadTake(decodeURIComponent(url.slice('/api/takes/'.length)));
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(take));
      } catch {
        res.writeHead(404).end('Missing or invalid take');
      }

      return;
    }

    const asset = assets.get(url);
    if (asset) {
      res.writeHead(200, { 'Content-Type': asset[0] }).end(asset[1]);
      return;
    }

    if (url.startsWith('/media/')) {
      try {
        const pin = decodeURIComponent(url.slice('/media/'.length));
        const { path, media } = await store.mediaFor(pin);
        await sendMedia(req, res, path, mediaTypes[media]);
      } catch (error) {
        if (res.headersSent) throw error;

        res.writeHead(404).end('Missing or invalid take');
      }

      return;
    }

    res.writeHead(404).end();
  }

  const server = createServer((req, res) => {
    route(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end('Studio I/O error');
      else res.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback address');

  origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    close: () => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
