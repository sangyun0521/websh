import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { SessionManager } from './sessions';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATIC_DIR = path.resolve(HERE, '../dist');
const BIN_DIR = path.resolve(HERE, '../bin');

const HOST = process.env.HOST ?? '127.0.0.1';
const PORT = Number(process.env.PORT ?? 3100);
// Port the browser should open (differs from PORT in dev, where Vite serves the UI).
const PUBLIC_PORT = Number(process.env.PUBLIC_PORT ?? PORT);
const SHELL =
  process.env.WEBSH_SHELL ??
  (os.platform() === 'win32' ? 'powershell.exe' : process.env.SHELL || 'bash');
const DEFAULT_CWD = process.env.WEBSH_CWD ?? os.homedir();
const ORPHAN_TTL_MS = clamp(Number(process.env.WEBSH_ORPHAN_TTL ?? 6 * 3600), 10, 20 * 86400) * 1000;
const MAX_SESSIONS = clamp(Number(process.env.WEBSH_MAX_SESSIONS ?? 50), 1, 1000);
const SCROLLBACK_LINES = clamp(Number(process.env.WEBSH_SCROLLBACK ?? 5000), 100, 100_000);
const MAX_UPLOAD_BYTES =clamp(Number(process.env.WEBSH_MAX_UPLOAD_MB ?? 1024), 1, 1 << 20) * 1024 * 1024;
const DOWNLOAD_LINK_TTL_MS = 60_000;
const TOKEN = loadToken();

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

const CSP = [
  "default-src 'self'",
  "connect-src 'self' ws: wss:",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

type ClientMessage =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'title'; title: string }
  | { type: 'kill' };

function clamp(n: number, min: number, max: number): number {
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : min;
}

function clampDim(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return Math.min(n, 1000);
}

/** Reuse a token across restarts so open browser tabs keep working; WEBSH_TOKEN overrides. */
function loadToken(): string {
  if (process.env.WEBSH_TOKEN) return process.env.WEBSH_TOKEN;
  const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'websh');
  const file = path.join(dir, 'token');
  if (process.env.WEBSH_ROTATE_TOKEN !== '1') {
    try {
      const saved = fs.readFileSync(file, 'utf8').trim();
      if (saved.length >= 16) return saved;
    } catch {
      // first run
    }
  }
  const token = crypto.randomBytes(24).toString('base64url');
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  } catch (err) {
    console.warn(`[websh] could not save token to ${file}: ${(err as Error).message}`);
  }
  return token;
}

function isValidToken(candidate: string | null | undefined): boolean {
  if (!candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function bearer(req: http.IncomingMessage): string | null {
  const h = req.headers.authorization;
  return h?.startsWith('Bearer ') ? h.slice(7) : null;
}

function shellEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith('WEBSH_')) env[k] = v;
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.TERM_PROGRAM = 'websh';
  env.WEBSH = '1';
  env.PATH = `${BIN_DIR}${path.delimiter}${process.env.PATH ?? ''}`;
  return env;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const manager = new SessionManager({
  shell: SHELL,
  env: shellEnv,
  orphanTtlMs: ORPHAN_TTL_MS,
  maxSessions: MAX_SESSIONS,
  scrollback: SCROLLBACK_LINES,
});

// ---------------------------------------------------------------------------
// HTTP: static UI, JSON API, file transfer
// ---------------------------------------------------------------------------

const downloadLinks = new Map<string, { file: string; expires: number }>();

async function handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');

  if (url.pathname.startsWith('/api/')) {
    if (!isValidToken(bearer(req))) return sendJson(res, 401, { error: 'unauthorized' });
    switch (`${req.method} ${url.pathname}`) {
      case 'GET /api/ping':
        return sendJson(res, 200, { ok: true });
      case 'GET /api/sessions':
        return sendJson(res, 200, manager.list());
      case 'POST /api/upload':
        return handleUpload(req, res, url.searchParams);
      case 'POST /api/download-link':
        return handleDownloadLink(res, url.searchParams);
      default:
        return sendJson(res, 404, { error: 'not found' });
    }
  }

  if (req.method === 'GET' && url.pathname.startsWith('/dl/')) {
    return handleDownload(res, url.pathname.slice(4));
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }
  serveStatic(url.pathname, res);
}

async function uniquePath(dir: string, name: string): Promise<string> {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 0; i < 1000; i++) {
    const candidate = path.join(dir, i === 0 ? name : `${stem} (${i})${ext}`);
    try {
      await fs.promises.access(candidate);
    } catch {
      return candidate;
    }
  }
  throw new Error('could not find a free file name');
}

async function handleUpload(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  params: URLSearchParams,
): Promise<void> {
  const session = manager.get(params.get('session'));
  if (!session) return sendJson(res, 404, { error: 'no such session' });

  const name = path.basename(params.get('name') ?? '').replace(/[\u0000-\u001f\u007f]/g, '');
  if (!name || name === '.' || name === '..') return sendJson(res, 400, { error: 'bad file name' });
  if (Number(req.headers['content-length'] ?? 0) > MAX_UPLOAD_BYTES) {
    return sendJson(res, 413, { error: 'file too large' });
  }

  const target = await uniquePath(session.cwd(), name);
  let received = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      received += chunk.length;
      if (received > MAX_UPLOAD_BYTES) cb(new Error('file too large'));
      else cb(null, chunk);
    },
  });

  try {
    await pipeline(req, limiter, fs.createWriteStream(target, { flags: 'wx' }));
  } catch (err) {
    await fs.promises.rm(target, { force: true });
    const tooLarge = received > MAX_UPLOAD_BYTES;
    return sendJson(res, tooLarge ? 413 : 500, { error: tooLarge ? 'file too large' : (err as Error).message });
  }
  console.log(`[websh] upload ${target} (${received} bytes)`);
  sendJson(res, 200, { path: target, bytes: received });
}

async function handleDownloadLink(res: http.ServerResponse, params: URLSearchParams): Promise<void> {
  const raw = params.get('path');
  if (!raw) return sendJson(res, 400, { error: 'missing path' });

  const base = manager.get(params.get('session'))?.cwd() ?? DEFAULT_CWD;
  const file = path.resolve(base, raw.replace(/^~(?=$|\/)/, os.homedir()));
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(file);
    await fs.promises.access(file, fs.constants.R_OK);
  } catch {
    return sendJson(res, 404, { error: `cannot read ${file}` });
  }
  if (!stat.isFile()) return sendJson(res, 400, { error: `${file} is not a regular file` });

  const nonce = crypto.randomBytes(18).toString('base64url');
  downloadLinks.set(nonce, { file, expires: Date.now() + DOWNLOAD_LINK_TTL_MS });
  sendJson(res, 200, { url: `/dl/${nonce}`, name: path.basename(file), size: stat.size });
}

/** One-time links let the browser stream big files to disk instead of buffering them in JS. */
async function handleDownload(res: http.ServerResponse, nonce: string): Promise<void> {
  const entry = downloadLinks.get(nonce);
  downloadLinks.delete(nonce);
  if (!entry || entry.expires < Date.now()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Download link expired');
    return;
  }
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(entry.file);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('File is gone');
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(entry.file))}`,
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(entry.file)
    .on('error', () => res.destroy())
    .pipe(res);
}

function serveStatic(pathname: string, res: http.ServerResponse): void {
  let rel: string;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400).end('Bad Request');
    return;
  }
  if (rel === '/') rel = '/index.html';

  const file = path.join(STATIC_DIR, rel);
  if (!file.startsWith(STATIC_DIR + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }

  fs.readFile(file, (err, data) => {
    if (err) {
      const hint = rel === '/index.html' ? 'UI not built. Run `npm run build`, or use `npm run dev`.' : 'Not Found';
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end(hint);
      return;
    }
    const headers: http.OutgoingHttpHeaders = {
      'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    };
    if (rel.endsWith('.html')) {
      headers['Content-Security-Policy'] = CSP;
      headers['Referrer-Policy'] = 'no-referrer';
    }
    res.writeHead(200, headers).end(data);
  });
}

// ---------------------------------------------------------------------------
// WebSocket: one connection per terminal pane, attached to a PTY session
// ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
  handleHttp(req, res).catch((err) => {
    console.error('[websh] http error', err);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
    else res.destroy();
  });
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 4 << 20 });
const alive = new WeakMap<WebSocket, boolean>();

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname !== '/ws' || !isValidToken(url.searchParams.get('token'))) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, url.searchParams));
});

function onConnection(ws: WebSocket, params: URLSearchParams): void {
  const cols = clampDim(params.get('cols'), 80);
  const rows = clampDim(params.get('rows'), 24);
  const requested = params.get('session');

  let session = manager.get(requested);
  const reattached = session !== undefined;
  const expired = Boolean(requested) && !reattached;
  if (!session) {
    const cwd = manager.get(params.get('cwdFrom'))?.cwd() ?? DEFAULT_CWD;
    try {
      session = manager.create({ cols, rows, cwd });
    } catch (err) {
      ws.close(1013, (err as Error).message.slice(0, 120));
      return;
    }
    console.log(`[websh] session ${session.id} started (pid ${session.pid}, ${cols}x${rows}, ${cwd})`);
  }

  const s = session;
  s.attach(ws, { reattached, expired }, cols, rows);
  alive.set(ws, true);
  ws.on('pong', () => alive.set(ws, true));

  ws.on('message', (raw, isBinary) => {
    if (isBinary) return;
    let msg: ClientMessage;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    switch (msg?.type) {
      case 'input':
        if (typeof msg.data === 'string') s.write(msg.data);
        break;
      case 'resize':
        s.resize(clampDim(msg.cols, 80), clampDim(msg.rows, 24));
        break;
      case 'title':
        if (typeof msg.title === 'string') s.setTitle(msg.title);
        break;
      case 'kill':
        s.kill();
        break;
    }
  });

  ws.on('close', () => s.detach(ws));
}

// Drop connections whose peer vanished without a close frame (sleep, network loss),
// and forget expired download links.
const housekeeping = setInterval(() => {
  for (const ws of wss.clients) {
    if (!alive.get(ws)) {
      ws.terminate();
      continue;
    }
    alive.set(ws, false);
    ws.ping();
  }
  const now = Date.now();
  for (const [nonce, entry] of downloadLinks) if (entry.expires < now) downloadLinks.delete(nonce);
}, 30_000);

function shutdown(): void {
  clearInterval(housekeeping);
  for (const ws of wss.clients) ws.close(1001, 'server shutdown');
  manager.killAll();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[websh] port ${PORT} is already in use. Set PORT=<other> to pick another.`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, HOST, () => {
  const shownHost = HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST;
  console.log(`[websh] listening on ${HOST}:${PORT} (shell: ${SHELL}, idle sessions kept ${ORPHAN_TTL_MS / 1000}s)`);
  console.log(`[websh] open: http://${shownHost}:${PUBLIC_PORT}/?token=${TOKEN}`);
  if (HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1') {
    console.warn('[websh] WARNING: bound to a non-loopback address. Anyone with the token gets a shell. Put this behind TLS.');
  }
});
