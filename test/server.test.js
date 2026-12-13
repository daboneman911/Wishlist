import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openDb } from '../src/db.js';
import { createServer } from '../src/server.js';

// A fake shop whose price we can change between checks.
let shopPrice = '59.99';
const shop = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(`<html><head><title>Fake Shop</title><meta property="og:site_name" content="Kettle Co">
    <script type="application/ld+json">{"@type":"Product","name":"Blue Kettle","image":"/k.png","brand":{"@type":"Brand","name":"Stagg"},
    "offers":{"@type":"Offer","price":"${shopPrice}","priceCurrency":"USD"}}</script></head></html>`);
});

const TOKEN = 'secret-code';
let app, base, shopUrl;
const call = (path, { method = 'GET', body, token = TOKEN, headers = {} } = {}) =>
  fetch(base + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json', ...headers },
    body: body == null ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });

before(async () => {
  await new Promise((r) => shop.listen(0, r));
  shopUrl = `http://127.0.0.1:${shop.address().port}/products/kettle`;
  app = createServer(openDb(':memory:'), { token: TOKEN, notifyUrl: '' });
  await new Promise((r) => app.listen(0, r));
  base = `http://127.0.0.1:${app.address().port}`;
});
after(() => {
  shop.close();
  app.close();
});

test('rejects requests without the token', async () => {
  assert.equal((await call('/api/items', { token: null })).status, 401);
  assert.equal((await call('/api/items', { token: 'wrong' })).status, 401);
});

test('login sets a session cookie that works', async () => {
  assert.equal((await call('/api/login', { method: 'POST', body: { token: 'nope' }, token: null })).status, 401);
  const res = await call('/api/login', { method: 'POST', body: { token: TOKEN }, token: null });
  const cookie = res.headers.get('set-cookie').split(';')[0];
  assert.equal((await call('/api/items', { token: null, headers: { cookie } })).status, 200);
});

test('add item from shared text, track price changes, dedupe', async () => {
  let res = await call('/api/items', { method: 'POST', body: { text: `Check out this kettle ${shopUrl}?utm_source=share` } });
  assert.equal(res.status, 201);
  const item = await res.json();
  assert.equal(item.title, 'Blue Kettle');
  assert.equal(item.merchant, 'Kettle Co');
  assert.equal(item.price, 59.99);
  assert.equal(item.url, shopUrl);
  assert.equal(item.image, shopUrl.replace('/products/kettle', '/k.png'));

  shopPrice = '44.50';
  res = await call(`/api/items/${item.id}/refresh`, { method: 'POST' });
  const refreshed = await res.json();
  assert.equal(refreshed.price, 44.5);
  assert.equal(refreshed.original_price, 59.99);
  assert.equal(refreshed.lowest_price, 44.5);
  assert.deepEqual(refreshed.history.map((h) => h.price), [59.99, 44.5]);

  // Sharing the same link again (plain-text body, like iOS Shortcuts can send) returns the existing item.
  res = await call('/api/items', { method: 'POST', body: shopUrl, headers: { 'content-type': 'text/plain' } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).duplicate, true);

  res = await call(`/api/items/${item.id}`, { method: 'PATCH', body: { target_price: '40', notes: 'for the office', price: '39.00' } });
  const edited = await res.json();
  assert.equal(edited.target_price, 40);
  assert.equal(edited.price, 39);
  assert.equal(edited.notes, 'for the office');

  // Store name can be overridden, and the override survives price checks.
  res = await call(`/api/items/${item.id}`, { method: 'PATCH', body: { merchant: 'My Store' } });
  assert.equal((await res.json()).merchant, 'My Store');
  res = await call(`/api/items/${item.id}/refresh`, { method: 'POST' });
  assert.equal((await res.json()).merchant, 'My Store');
  res = await call(`/api/items/${item.id}`, { method: 'PATCH', body: { merchant: '' } });
  assert.equal((await res.json()).merchant, '127.0.0.1');
  res = await call(`/api/items/${item.id}/refresh`, { method: 'POST' });
  assert.equal((await res.json()).merchant, 'Kettle Co');

  // Brand is detected, can be overridden, and blank goes back to automatic.
  assert.equal((await (await call(`/api/items/${item.id}`)).json()).brand, 'Stagg');
  res = await call(`/api/items/${item.id}`, { method: 'PATCH', body: { brand: 'Fellow' } });
  assert.equal((await res.json()).brand, 'Fellow');
  res = await call(`/api/items/${item.id}/refresh`, { method: 'POST' });
  assert.equal((await res.json()).brand, 'Fellow');
  await call(`/api/items/${item.id}`, { method: 'PATCH', body: { brand: '' } });
  res = await call(`/api/items/${item.id}/refresh`, { method: 'POST' });
  assert.equal((await res.json()).brand, 'Stagg');

  // Mark as purchased and back.
  res = await call(`/api/items/${item.id}`, { method: 'PATCH', body: { purchased: true } });
  assert.ok((await res.json()).purchased_at);
  res = await call(`/api/items/${item.id}`, { method: 'PATCH', body: { purchased: false } });
  assert.equal((await res.json()).purchased_at, null);

  assert.equal((await call(`/api/items/${item.id}`, { method: 'DELETE' })).status, 200);
  assert.deepEqual(await (await call('/api/items')).json(), []);
});

test('rejects bad links', async () => {
  const res = await call('/api/items', { method: 'POST', body: { text: 'no link' } });
  assert.equal(res.status, 400);
});

test('serves the app and blocks path traversal', async () => {
  assert.equal((await fetch(base + '/share?url=x')).status, 200);
  assert.equal((await fetch(base + '/manifest.webmanifest')).status, 200);
  assert.equal((await fetch(base + '/../package.json')).status, 404);
  assert.equal((await fetch(base + '/%2e%2e/package.json')).status, 404);
});
