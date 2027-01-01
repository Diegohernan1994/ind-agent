import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve, extname, sep } from 'node:path';
import { onRequest as crm } from '../functions/api/crm/[[route]].js';
import { onRequest as rep } from '../functions/api/rep-desk/[[route]].js';
import { onRequestPost as chat } from '../functions/api/ai-chat.js';
import { onRequestPost as contact } from '../functions/api/contact.js';
import * as client from '../functions/api/client-auth.js';

export async function localDatabase(schema = null) {
  const mf = new Miniflare({
    ...convertV4MiniflareOptions({
      modules: true,
      script: 'export default {fetch(){return new Response(null,{status:404})}}',
      d1Databases: ['DB'],
      compatibilityDate: '2025-10-01',
      host: '127.0.0.1',
      cf: false,
    }),
    telemetry: { enabled: false },
    enableDevRegistry: false,
  });
  try {
    const db = await mf.getD1Database('DB');
    const sql = schema ?? (await readFile(new URL('../crm-d1-schema.sql', import.meta.url), 'utf8'));
    const parts = sql
      .replace(/--.*/g, '')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    for (let i = 0; i < parts.length; i += 15)
      await db.batch(parts.slice(i, i + 15).map((s) => db.prepare(s)));
    return { db, stop: () => mf.dispose() };
  } catch (e) {
    await mf.dispose();
    throw e;
  }
}

export function dispatch(request, env) {
  const [, , group, ...route] = new URL(request.url).pathname.split('/');
  const handler = {
    crm,
    'rep-desk': rep,
    'ai-chat': chat,
    contact,
    'client-auth': request.method === 'GET' ? client.onRequestGet : client.onRequestPost,
  }[group];
  if (!handler) return new Response(null, { status: 404 });
  return handler({ request, env, params: { route: route.map(decodeURIComponent) } });
}

// Local-only preview, no credentials, remote bindings, AI calls or lead notifications.
export async function launchSite(output = 'dist') {
  const { db, stop } = await localDatabase();
  const dir = resolve(output);
  const types = {
    '.html': 'text/html',
    '.js': 'text/javascript',
    '.css': 'text/css',
    '.svg': 'image/svg+xml',
    '.woff2': 'font/woff2',
    '.png': 'image/png',
    '.webp': 'image/webp',
  };
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://127.0.0.1').pathname;
      if (path.startsWith('/api/')) {
        const payload = [];
        for await (const chunk of req) payload.push(chunk);
        const request = new Request(origin + req.url, {
          method: req.method,
          headers: req.headers,
          body: payload.length ? Buffer.concat(payload) : undefined,
        });
        const response = await dispatch(request, { DB: db });
        res.writeHead(response.status, Object.fromEntries(response.headers));
        return res.end(Buffer.from(await response.arrayBuffer()));
      }
      if (path === '/') {
        res.writeHead(302, { Location: '/crm/' });
        return res.end();
      }
      const target = resolve(dir, '.' + decodeURIComponent(path));
      if (!target.startsWith(dir + sep)) throw new Error('Outside preview');
      const file = (await stat(target)).isDirectory() ? resolve(target, 'index.html') : target;
      const bytes = await readFile(file);
      res.setHeader('Content-Type', (types[extname(file)] || 'application/octet-stream') + '; charset=utf-8');
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; form-action 'self'",
      );
      res.end(bytes);
    } catch (e) {
      res.statusCode = e.code === 'ENOENT' ? 404 : 500;
      res.end('Preview error');
    }
  });
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
  const origin = 'http://127.0.0.1:' + server.address().port;
  return {
    origin,
    db,
    stop: async () => {
      server.close();
      server.closeAllConnections();
      await stop();
    },
  };
}
