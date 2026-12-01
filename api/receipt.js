/**
 * Vercel Serverless Function: /api/receipt
 * Stores and retrieves receipt data per client slug across all browsers.
 * Supports:
 *   1. Upstash / Vercel KV REST API (KV_REST_API_URL, UPSTASH_REDIS_REST_URL, or custom *_REST_API_URL)
 *   2. Standard Redis / Redis Cloud / Upstash TCP/TLS URL (REDIS_URL, KV_URL, or custom *_REDIS_URL)
 */

const net = require('net');
const tls = require('tls');

function findStorageBackend() {
  // 1. Direct REST API env vars (KV_* or UPSTASH_REDIS_* or any custom Vercel prefix *_REST_API_URL)
  const restCandidates = [
    [process.env.KV_REST_API_URL, process.env.KV_REST_API_TOKEN],
    [process.env.UPSTASH_REDIS_REST_URL, process.env.UPSTASH_REDIS_REST_TOKEN]
  ];

  for (const key of Object.keys(process.env)) {
    if (key.endsWith('_REST_API_URL') && process.env[key]) {
      const tokenKey = key.replace(/_REST_API_URL$/, '_REST_API_TOKEN');
      if (process.env[tokenKey]) {
        restCandidates.push([process.env[key], process.env[tokenKey]]);
      }
    }
  }

  for (const [rawUrl, token] of restCandidates) {
    if (rawUrl && token && /^https?:\/\//i.test(rawUrl)) {
      return { type: 'rest', url: rawUrl.replace(/\/+$/, ''), token };
    }
  }

  // 2. Standard Redis TCP/TLS connection string (Redis Cloud REDIS_URL, Upstash KV_URL, etc.)
  const tcpCandidates = [
    process.env.REDIS_URL,
    process.env.KV_URL,
    process.env.UPSTASH_REDIS_URL
  ];

  for (const key of Object.keys(process.env)) {
    if ((key.endsWith('_REDIS_URL') || key.endsWith('_URL')) && process.env[key]) {
      tcpCandidates.push(process.env[key]);
    }
  }

  for (const connStr of tcpCandidates) {
    if (connStr && /^rediss?:\/\//i.test(connStr)) {
      return { type: 'tcp', url: connStr };
    }
  }

  return null;
}

function sanitizeSlug(raw) {
  return (raw || '')
    .toString()
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^\w\-]+/g, '')
    .replace(/\-\-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

async function redisRestCommand(backend, command) {
  const res = await fetch(backend.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${backend.token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(command)
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Redis REST error (${res.status}): ${text}`);
  }

  const json = await res.json();
  if (json && json.error) {
    throw new Error(`Redis REST command error: ${json.error}`);
  }
  return json ? json.result : null;
}

function encodeResp(args) {
  const parts = [Buffer.from(`*${args.length}\r\n`, 'utf8')];
  for (const arg of args) {
    const buf = Buffer.from(String(arg), 'utf8');
    parts.push(Buffer.from(`$${buf.length}\r\n`, 'utf8'), buf, Buffer.from('\r\n', 'utf8'));
  }
  return Buffer.concat(parts);
}

function parseRespValue(buf, offset) {
  if (offset >= buf.length) return null;
  const crlf = buf.indexOf('\r\n', offset);
  if (crlf === -1) return null;

  const type = buf[offset];
  const line = buf.toString('utf8', offset + 1, crlf);

  if (type === 43) { // '+' Simple String
    return { value: line, next: crlf + 2 };
  }
  if (type === 45) { // '-' Error
    return { error: line, next: crlf + 2 };
  }
  if (type === 58) { // ':' Integer
    return { value: Number(line), next: crlf + 2 };
  }
  if (type === 36) { // '$' Bulk String
    const len = Number(line);
    if (len === -1) return { value: null, next: crlf + 2 };
    const start = crlf + 2;
    const end = start + len;
    if (buf.length < end + 2) return null;
    return { value: buf.toString('utf8', start, end), next: end + 2 };
  }
  if (type === 42) { // '*' Array
    const count = Number(line);
    if (count === -1) return { value: null, next: crlf + 2 };
    const arr = [];
    let pos = crlf + 2;
    for (let i = 0; i < count; i++) {
      const item = parseRespValue(buf, pos);
      if (!item) return null;
      if (item.error) return item;
      arr.push(item.value);
      pos = item.next;
    }
    return { value: arr, next: pos };
  }

  return { error: `Unsupported RESP byte: ${type}`, next: crlf + 2 };
}

function redisTcpPipeline(connStr, commands) {
  return new Promise((resolve, reject) => {
    const u = new URL(connStr);
    const isTls = u.protocol === 'rediss:';
    const host = u.hostname;
    const port = Number(u.port) || 6379;
    const username = u.username ? decodeURIComponent(u.username) : '';
    const password = u.password ? decodeURIComponent(u.password) : '';
    const dbMatch = u.pathname && u.pathname.match(/^\/(\d+)/);
    const db = dbMatch ? Number(dbMatch[1]) : 0;

    const pipeline = [];
    if (password) {
      pipeline.push(username ? ['AUTH', username, password] : ['AUTH', password]);
    }
    if (db > 0) {
      pipeline.push(['SELECT', String(db)]);
    }
    const resultOffset = pipeline.length;
    for (const cmd of commands) {
      pipeline.push(cmd);
    }

    const payload = Buffer.concat(pipeline.map(encodeResp));
    let rx = Buffer.alloc(0);
    let settled = false;

    const socket = isTls
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port });

    const done = (err, val) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch (e) {}
      if (err) reject(err);
      else resolve(val);
    };

    socket.setTimeout(6000);
    socket.on('timeout', () => done(new Error('Redis TCP connection timed out')));
    socket.on('error', (err) => done(err));
    socket.on('connect', () => {
      socket.write(payload);
    });

    socket.on('data', (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      const parsed = [];
      let pos = 0;
      while (parsed.length < pipeline.length) {
        const res = parseRespValue(rx, pos);
        if (!res) break;
        if (res.error) {
          return done(new Error(`Redis error: ${res.error}`));
        }
        parsed.push(res.value);
        pos = res.next;
      }
      if (parsed.length === pipeline.length) {
        done(null, parsed.slice(resultOffset));
      }
    });
  });
}

async function kvGet(backend, keys) {
  if (backend.type === 'rest') {
    const out = [];
    for (const key of keys) {
      out.push(await redisRestCommand(backend, ['GET', key]));
    }
    return out;
  }
  return redisTcpPipeline(backend.url, keys.map((k) => ['GET', k]));
}

async function kvSet(backend, pairs) {
  if (backend.type === 'rest') {
    for (const [k, v] of pairs) {
      await redisRestCommand(backend, ['SET', k, v]);
    }
    return;
  }
  await redisTcpPipeline(backend.url, pairs.map(([k, v]) => ['SET', k, v]));
}

async function readJsonBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'string') return JSON.parse(req.body);
    if (Buffer.isBuffer(req.body)) return JSON.parse(req.body.toString('utf8'));
    if (typeof req.body === 'object') return req.body;
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        resolve(raw ? JSON.parse(raw) : null);
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  const backend = findStorageBackend();
  if (!backend) {
    return res.status(200).json({
      ok: false,
      persistent: false,
      backend: 'none',
      error: 'No Redis database connected on Vercel. Add Upstash Redis or Redis in Vercel Dashboard -> Storage and redeploy.'
    });
  }

  try {
    const urlObj = new URL(req.url || '/', 'http://localhost');
    const querySlug = (req.query && req.query.slug) || urlObj.searchParams.get('slug') || '';

    if (req.method === 'GET') {
      const slug = sanitizeSlug(querySlug);
      const keysToCheck = slug ? [`receipt:${slug}`, 'receipt:latest'] : ['receipt:latest'];
      const values = await kvGet(backend, keysToCheck);
      const raw = values.find((v) => typeof v === 'string' && v.length > 0) || null;
      const data = raw ? JSON.parse(raw) : null;
      return res.status(200).json({ ok: true, persistent: true, backend: backend.type, data });
    }

    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body || typeof body !== 'object') {
        return res.status(400).json({ ok: false, persistent: true, error: 'Invalid request body' });
      }

      const slug = sanitizeSlug((body.recipient && body.recipient.slug) || querySlug);
      const serialized = JSON.stringify(body);
      const pairs = [['receipt:latest', serialized]];
      if (slug) {
        pairs.unshift([`receipt:${slug}`, serialized]);
      }

      await kvSet(backend, pairs);
      return res.status(200).json({ ok: true, persistent: true, backend: backend.type, slug, data: body });
    }

    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  } catch (err) {
    console.error('Receipt API error:', err);
    return res.status(500).json({
      ok: false,
      persistent: false,
      backend: backend.type,
      error: err.message || 'Internal server error'
    });
  }
};
