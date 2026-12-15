import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname } from 'node:path';
import { timingSafeEqual, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { normalizeUrl, extractUrl, siteName, merchantFromUrl, guessBrand } from './scraper.js';
import { refreshItem, offerFor, parseVariants } from './tracker.js';
import { VERSION, BUILD } from './version.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
};
const COOKIE = 'wishlist_session';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sha = (s) => createHash('sha256').update(String(s)).digest();
const safeEqual = (a, b) => timingSafeEqual(sha(a), sha(b));

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function isAuthed(req, config) {
  if (!config.token) return true;
  const header = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  const candidate = header || cookies(req)[COOKIE];
  return Boolean(candidate) && safeEqual(candidate, config.token);
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new HttpError(413, 'Request too large');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  const type = req.headers['content-type'] || '';
  if (type.includes('application/x-www-form-urlencoded')) return Object.fromEntries(new URLSearchParams(text));
  try {
    return JSON.parse(text);
  } catch {
    // iOS Shortcuts sometimes sends a bare URL as the body.
    return { url: text.trim() };
  }
}

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'content-type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

async function serveStatic(res, pathname) {
  let rel = pathname === '/' || pathname === '/share' ? '/index.html' : pathname;
  const file = normalize(join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) throw new HttpError(404, 'Not found');
  try {
    const data = await readFile(file);
    res.writeHead(200, {
      'content-type': TYPES[extname(file)] || 'application/octet-stream',
      // App code revalidates on every load so an update shows up straight away; images can be cached.
      'cache-control': ['.html', '.js', '.css', '.webmanifest'].includes(extname(file)) ? 'no-cache' : 'public, max-age=3600',
      'x-content-type-options': 'nosniff',
    });
    res.end(data);
  } catch {
    throw new HttpError(404, 'Not found');
  }
}

// When the size changes, price and stock switch to that size straight away, using the sizes saved at the last check.
const sqlNow = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
function sizeFields(db, item, fields) {
  if (!('size' in fields) || fields.size === item.size) return {};
  const variants = parseVariants(item);
  if (!variants.length) return {};
  const offer = offerFor(fields.size, variants, { price: item.price, available: item.available === 1 });
  const out = { available: offer.available ? 1 : 0 };
  out.list_price = offer.listPrice && offer.price && offer.listPrice > offer.price ? offer.listPrice : null;
  if (offer.price != null && offer.price !== item.price) {
    out.price = offer.price;
    out.lowest_price = item.lowest_price == null ? offer.price : Math.min(item.lowest_price, offer.price);
    out.last_changed = sqlNow();
    db.addHistory(item.id, offer.price, item.currency);
  }
  return out;
}

function numOrNull(v) {
  if (v === '' || v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, 'Prices must be positive numbers');
  return Math.round(n * 100) / 100;
}

export function createServer(db, config) {
  const pending = new Map(); // item id -> refresh promise (avoid duplicate concurrent scrapes)
  const refresh = (id) => {
    if (!pending.has(id)) pending.set(id, refreshItem(db, id, config).finally(() => pending.delete(id)));
    return pending.get(id);
  };
  const withHistory = (item) =>
    item && {
      ...item,
      merchant: item.merchant || merchantFromUrl(item.url),
      brand: item.brand || guessBrand(item.title, item.url),
      history: db.history(item.id),
    };

  const codeSet = (item) => new Set((item?.codes || '').split(' ').filter(Boolean));
  const sharedCode = (a, b) => {
    const bs = codeSet(b);
    return [...codeSet(a)].find((c) => bs.has(c)) || null;
  };

  // A newly added link joins an item on the list from another store when they share a product code.
  function autoGroup(item) {
    if (!item?.codes || item.group_id != null) return null;
    for (const other of db.list()) {
      if (other.id === item.id || other.purchased_at || other.site === item.site) continue;
      const code = sharedCode(item, other);
      if (code) {
        db.join(item.id, other.id);
        // Name the product by its first store, as its card does.
        const first = db.members(db.get(other.id))[0];
        return { id: first.id, title: first.title, merchant: first.merchant || merchantFromUrl(first.url), code: code.replace(/^\w+:/, '') };
      }
    }
    return null;
  }

  async function addItem(body) {
    const raw = body.url || extractUrl(body.text) || extractUrl(body.title);
    if (!raw) throw new HttpError(400, 'No link found. Share a product page URL.');
    let url;
    try {
      url = normalizeUrl(extractUrl(raw) || raw);
    } catch (err) {
      throw new HttpError(400, `That doesn't look like a valid link (${err.message}).`);
    }
    // group_with: the id of an item this link is another store for.
    let target = null;
    if (body.group_with != null && body.group_with !== '') {
      target = db.get(Number(body.group_with));
      if (!target) throw new HttpError(404, 'The item to add a store to was not found');
    }
    const sameGroup = (a, b) => a.id === b.id || (a.group_id != null && a.group_id === (b.group_id ?? b.id));
    const existing = db.byUrl(url);
    if (existing && (!target || sameGroup(existing, target))) {
      const item = await refresh(existing.id);
      return { status: 200, body: { ...withHistory(item), duplicate: true } };
    }
    if (existing) {
      // A link already on the list becomes another store for the target item.
      db.join(existing.id, target.id);
      const item = (await refresh(existing.id)) || db.get(existing.id);
      return { status: 200, body: { ...withHistory(item), grouped: true, moved: true, codes_differ: codesDiffer(item, target) } };
    }
    // Shared "title" is often the page title; keep it only if it isn't just the URL.
    const title = body.title && !/^https?:\/\//.test(body.title) ? String(body.title).slice(0, 300) : null;
    let item = db.insert(url, title, siteName(url), merchantFromUrl(url), body.notes ? String(body.notes).slice(0, 2000) : null);
    if (target) item = db.join(item.id, target.id);
    // Wait briefly for the first price check so the share sheet can show a result.
    const checked = refresh(item.id).then((it) => {
      const auto = target ? null : autoGroup(it);
      return { item: db.get(it.id), auto };
    });
    const result = await Promise.race([checked, new Promise((r) => setTimeout(() => r(null), 25000))]);
    const out = withHistory(result?.item || db.get(item.id));
    if (target) {
      out.grouped = true;
      out.codes_differ = codesDiffer(out, db.get(target.id));
    }
    if (result?.auto) out.auto_grouped = result.auto;
    return { status: 201, body: out };
  }

  // True when both links have product codes and none of them match: probably not the same product.
  function codesDiffer(a, b) {
    return Boolean(a?.codes && b?.codes && !sharedCode(a, b));
  }

  // Exchange rates (base EUR) for comparing stores that price in different currencies; cached for 12 hours.
  let rates = null;
  async function getRates() {
    if (rates && Date.now() - rates.fetched < 12 * 3600_000) return rates.data;
    if (!config.ratesUrl) return {};
    try {
      const res = await fetch(config.ratesUrl, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      const data = { base: json.base, date: json.date, rates: { ...json.rates, [json.base]: 1 } };
      rates = { fetched: Date.now(), data };
      return data;
    } catch (err) {
      console.warn('Could not fetch exchange rates:', err.message);
      // Try again in 30 minutes rather than on every request.
      rates = { fetched: Date.now() - 11.5 * 3600_000, data: rates?.data || {} };
      return rates.data;
    }
  }

  async function api(req, res, url) {
    const parts = url.pathname.split('/').filter(Boolean); // ['api', 'items', ':id', ...]
    const method = req.method;

    if (parts[1] === 'login' && method === 'POST') {
      const { token } = await readJson(req);
      if (config.token && !(token && safeEqual(token, config.token))) throw new HttpError(401, 'Wrong access code');
      const secure = req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted ? '; Secure' : '';
      return send(res, 200, { ok: true }, {
        'set-cookie': `${COOKIE}=${encodeURIComponent(token || '')}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000${secure}`,
      });
    }

    if (!isAuthed(req, config)) throw new HttpError(401, 'Not signed in');

    if (parts[1] === 'session') return send(res, 200, { ok: true, authRequired: Boolean(config.token), version: VERSION, build: BUILD });

    if (parts[1] === 'rates' && method === 'GET') return send(res, 200, await getRates());

    if (parts[1] === 'refresh-all' && method === 'POST') {
      const items = db.list().filter((i) => !i.purchased_at);
      (async () => {
        for (const it of items) await refresh(it.id).catch(() => {});
      })();
      return send(res, 202, { queued: items.length });
    }

    if (parts[1] !== 'items') throw new HttpError(404, 'Not found');

    if (parts.length === 2) {
      if (method === 'GET') return send(res, 200, db.list().map(withHistory));
      if (method === 'POST') {
        const { status, body } = await addItem(await readJson(req));
        return send(res, status, body);
      }
    }

    const id = Number(parts[2]);
    const item = Number.isInteger(id) ? db.get(id) : null;
    if (!item) throw new HttpError(404, 'Item not found');

    if (parts.length === 3) {
      if (method === 'GET') return send(res, 200, withHistory(item));
      if (method === 'DELETE') {
        db.remove(id);
        return send(res, 200, { ok: true });
      }
      if (method === 'PATCH') {
        const body = await readJson(req);
        const fields = {};
        if ('title' in body) fields.title = String(body.title || '').slice(0, 300) || null;
        if ('merchant' in body) {
          const merchant = String(body.merchant || '').trim().slice(0, 60);
          // Blank resets to automatic detection on the next price check.
          fields.merchant = merchant || merchantFromUrl(item.url);
          fields.merchant_locked = merchant ? 1 : 0;
        }
        if ('brand' in body) {
          const brand = String(body.brand || '').trim().slice(0, 60);
          // Blank resets to automatic detection.
          fields.brand = brand || null;
          fields.brand_locked = brand ? 1 : 0;
        }
        if ('color' in body) {
          const color = String(body.color || '').trim().slice(0, 60);
          // Blank resets to automatic detection on the next price check.
          fields.color = color || null;
          fields.color_locked = color ? 1 : 0;
        }
        if ('purchased' in body) {
          fields.purchased_at = body.purchased ? new Date().toISOString().replace('T', ' ').slice(0, 19) : null;
        }
        if ('notes' in body) fields.notes = String(body.notes || '').slice(0, 2000) || null;
        if ('target_price' in body) fields.target_price = numOrNull(body.target_price);
        if ('size' in body) fields.size = String(body.size ?? '').trim().slice(0, 30) || null;
        // Notes, target price, size and purchased state belong to the product, so they apply to every store's link.
        const shared = Object.fromEntries(['notes', 'target_price', 'purchased_at', 'size'].filter((k) => k in fields).map((k) => [k, fields[k]]));
        if (Object.keys(shared).length) for (const m of db.members(item)) if (m.id !== id) db.update(m.id, { ...shared, ...sizeFields(db, m, shared) });
        Object.assign(fields, sizeFields(db, item, fields));
        if (body.ungroup) fields.group_id = null;
        if ('price' in body) {
          // Manual price entry (for sites that block automatic checks).
          const price = numOrNull(body.price);
          if (price != null && price !== item.price) {
            fields.price = price;
            fields.status = 'ok';
            fields.error = null;
            fields.currency = item.currency || 'USD';
            fields.original_price = item.original_price ?? price;
            fields.lowest_price = item.lowest_price == null ? price : Math.min(item.lowest_price, price);
            fields.last_changed = new Date().toISOString().replace('T', ' ').slice(0, 19);
            db.addHistory(id, price, fields.currency);
          }
        }
        return send(res, 200, withHistory(db.update(id, fields)));
      }
    }

    if (parts[3] === 'refresh' && method === 'POST') return send(res, 200, withHistory(await refresh(id)));

    throw new HttpError(405, 'Method not allowed');
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      return await serveStatic(res, url.pathname);
    } catch (err) {
      const status = err.status || 500;
      if (status === 500) console.error(err);
      if (!res.headersSent) send(res, status, { error: status === 500 ? 'Something went wrong' : err.message });
      else res.end();
    }
  });
}
