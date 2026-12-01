/**
 * Vercel Serverless Function: /api/receipt
 * Stores and retrieves receipt data per client slug using Upstash / Vercel KV Redis REST API
 * so clean URLs like https://pprs.click/requirement/alex-bryan/ work across all browsers.
 */

function getRedisConfig() {
  const url = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
  return { url, token };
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

async function redisCommand(config, command) {
  const res = await fetch(config.url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(command)
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Redis error (${res.status}): ${text}`);
  }

  return res.json();
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  const config = getRedisConfig();
  if (!config.url || !config.token) {
    return res.status(200).json({
      ok: false,
      persistent: false,
      error: 'Cloud storage not connected. Connect Upstash Redis in Vercel Storage so edits sync across browsers.'
    });
  }

  try {
    if (req.method === 'GET') {
      const slug = sanitizeSlug(req.query && req.query.slug);
      let raw = null;

      if (slug) {
        const bySlug = await redisCommand(config, ['GET', `receipt:${slug}`]);
        raw = bySlug && bySlug.result;
      }

      if (!raw) {
        const latest = await redisCommand(config, ['GET', 'receipt:latest']);
        raw = latest && latest.result;
      }

      const data = raw ? JSON.parse(raw) : null;
      return res.status(200).json({ ok: true, persistent: true, data });
    }

    if (req.method === 'POST') {
      let body = req.body;
      if (typeof body === 'string') {
        body = JSON.parse(body);
      }

      if (!body || typeof body !== 'object') {
        return res.status(400).json({ ok: false, persistent: true, error: 'Invalid request body' });
      }

      const slug = sanitizeSlug(
        (body.recipient && body.recipient.slug) || (req.query && req.query.slug)
      );
      const serialized = JSON.stringify(body);

      if (slug) {
        await redisCommand(config, ['SET', `receipt:${slug}`, serialized]);
      }
      await redisCommand(config, ['SET', 'receipt:latest', serialized]);

      return res.status(200).json({ ok: true, persistent: true, slug, data: body });
    }

    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ ok: false, error: 'Method not allowed' });
  } catch (err) {
    console.error('Receipt API error:', err);
    return res.status(500).json({
      ok: false,
      persistent: true,
      error: err.message || 'Internal server error'
    });
  }
};
