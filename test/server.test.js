import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openDb } from '../src/db.js';
import { createServer } from '../src/server.js';

// A fake shop whose price we can change between checks.
let shopPrice = '59.99';
// Other stores selling the same kettle (same barcode) and a different one.
const otherShops = {
  '/kettle-elsewhere': { price: '52.00', gtin: '0012345678905', name: 'Stagg EKG Kettle' },
  '/another-kettle': { price: '30.00', gtin: '0099999999997', name: 'Red Kettle' },
  '/no-code-kettle': { price: '61.00', gtin: null, name: 'Kettle' },
};
// A Shopify sneaker store: sizes in two colours; the page's chosen colour is Black.
let shoeSizes = { 9: [100, true], 10: [90, false], 11: [110, true] };
const shoeJson = () => ({
  title: 'Runner',
  options: [{ name: 'Color' }, { name: 'Size' }],
  variants: [
    ...Object.entries(shoeSizes).map(([size, [price, available]], i) => ({
      id: i + 1, option1: 'Black', option2: size, price: price * 100, available, compare_at_price: size === '10' ? 12000 : null,
    })),
    { id: 99, option1: 'White', option2: '10', price: 5000, available: true },
  ],
});
const notifications = [];
const notifier = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c)).on('end', () => {
    notifications.push({ title: req.headers.title, body });
    res.end('ok');
  });
});

const shop = http.createServer((req, res) => {
  if (req.url === '/products/runner.js') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(shoeJson()));
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  if (req.url === '/products/runner') return res.end('<html><head><script src="https://cdn.shopify.com/x.js"></script><title>Runner</title></head></html>');
  const other = otherShops[req.url];
  if (other) {
    const gtin = other.gtin ? `"gtin13":"${other.gtin}",` : '';
    return res.end(`<html><head><script type="application/ld+json">{"@type":"Product","name":"${other.name}",${gtin}
      "offers":{"@type":"Offer","price":"${other.price}","priceCurrency":"USD"}}</script></head></html>`);
  }
  res.end(`<html><head><title>Fake Shop</title><meta property="og:site_name" content="Kettle Co">
    <script type="application/ld+json">{"@type":"Product","name":"Blue Kettle","image":"/k.png","brand":{"@type":"Brand","name":"Stagg"},
    "gtin13":"0012345678905","offers":{"@type":"Offer","price":"${shopPrice}","priceCurrency":"USD"}}</script></head></html>`);
});

const TOKEN = 'secret-code';
let app, base, shopUrl;
const config = { token: TOKEN, notifyUrl: '' };
const call = (path, { method = 'GET', body, token = TOKEN, headers = {} } = {}) =>
  fetch(base + path, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json', ...headers },
    body: body == null ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });

before(async () => {
  await new Promise((r) => shop.listen(0, r));
  await new Promise((r) => notifier.listen(0, r));
  shopUrl = `http://127.0.0.1:${shop.address().port}/products/kettle`;
  app = createServer(openDb(':memory:'), config);
  await new Promise((r) => app.listen(0, r));
  base = `http://127.0.0.1:${app.address().port}`;
});
after(() => {
  shop.close();
  notifier.close();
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
  const session = await (await call('/api/session')).json();
  assert.match(session.version, /^\d+\.\d+\.\d+$/);
  assert.match(session.build, /^[0-9a-f]{12}$/);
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

test('the same item at several stores', async () => {
  shopPrice = '59.99';
  const kettle = await (await call('/api/items', { method: 'POST', body: { url: shopUrl } })).json();
  await call(`/api/items/${kettle.id}`, { method: 'PATCH', body: { target_price: '50', notes: 'gift' } });
  const port = new URL(shopUrl).port;

  // A link from another store with the same barcode is grouped automatically.
  let res = await call('/api/items', { method: 'POST', body: { url: `http://localhost:${port}/kettle-elsewhere` } });
  assert.equal(res.status, 201);
  const elsewhere = await res.json();
  assert.equal(elsewhere.auto_grouped.id, kettle.id);
  assert.equal(elsewhere.auto_grouped.code, '00012345678905');
  assert.equal(elsewhere.group_id, kettle.id);
  assert.equal(elsewhere.target_price, 50, 'takes on the target price');
  assert.equal(elsewhere.notes, 'gift');

  // A link added to the item by hand is grouped, with a warning when its product code differs.
  res = await call('/api/items', { method: 'POST', body: { url: `http://localhost:${port}/another-kettle`, group_with: elsewhere.id } });
  const another = await res.json();
  assert.equal(another.group_id, kettle.id);
  assert.equal(another.grouped, true);
  assert.equal(another.codes_differ, true);
  res = await call('/api/items', { method: 'POST', body: { url: `http://localhost:${port}/no-code-kettle`, group_with: kettle.id } });
  assert.equal((await res.json()).codes_differ, false, 'no warning when a page has no codes to compare');

  // Adding a store that's already in the group is a duplicate.
  res = await call('/api/items', { method: 'POST', body: { url: shopUrl, group_with: another.id } });
  assert.equal((await res.json()).duplicate, true);

  // Notes, target price and purchased state apply to every store.
  await call(`/api/items/${another.id}`, { method: 'PATCH', body: { target_price: '45', purchased: true } });
  let all = await (await call('/api/items')).json();
  assert.equal(all.length, 4);
  assert.ok(all.every((i) => i.target_price === 45 && i.purchased_at && i.group_id === kettle.id));
  await call(`/api/items/${kettle.id}`, { method: 'PATCH', body: { purchased: false } });

  // One store can be split back out; a link already on the list can be moved into a group.
  res = await call(`/api/items/${another.id}`, { method: 'PATCH', body: { ungroup: true } });
  assert.equal((await res.json()).group_id, null);
  res = await call('/api/items', { method: 'POST', body: { url: `http://localhost:${port}/another-kettle`, group_with: kettle.id } });
  const moved = await res.json();
  assert.equal(moved.moved, true);
  assert.equal(moved.group_id, kettle.id);

  for (const i of all) await call(`/api/items/${i.id}`, { method: 'DELETE' });
  assert.deepEqual(await (await call('/api/items')).json(), []);
});

test('sizes: price and stock follow your size, with back-in-stock alerts', async () => {
  const url = shopUrl.replace('/products/kettle', '/products/runner');
  let item = await (await call('/api/items', { method: 'POST', body: { url } })).json();
  const sizes = JSON.parse(item.variants);
  assert.deepEqual(sizes.map((v) => v.name), ['9', '10', '11'], 'only the chosen colour');
  assert.equal(item.price, 100, 'with no size picked: the cheapest size in stock');
  assert.equal(item.available, 1);

  // Picking a size switches price, stock and the regular (crossed-out) price at once.
  item = await (await call(`/api/items/${item.id}`, { method: 'PATCH', body: { size: 'US 10' } })).json();
  assert.deepEqual([item.size, item.price, item.available, item.list_price], ['US 10', 90, 0, 120]);

  // Size 10 comes back in stock: one notification.
  config.notifyUrl = `http://127.0.0.1:${notifier.address().port}/`;
  shoeSizes = { ...shoeSizes, 10: [90, true] };
  item = await (await call(`/api/items/${item.id}/refresh`, { method: 'POST' })).json();
  assert.equal(item.available, 1);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0].title, /Back in stock in size US 10/);
  item = await (await call(`/api/items/${item.id}/refresh`, { method: 'POST' })).json();
  assert.equal(notifications.length, 1, 'no repeat while it stays in stock');
  config.notifyUrl = '';

  // A size the store doesn't list counts as unavailable.
  item = await (await call(`/api/items/${item.id}`, { method: 'PATCH', body: { size: '14' } })).json();
  assert.equal(item.available, 0);
  item = await (await call(`/api/items/${item.id}`, { method: 'PATCH', body: { size: '' } })).json();
  assert.deepEqual([item.size, item.price, item.available], [null, 90, 1]);
  await call(`/api/items/${item.id}`, { method: 'DELETE' });
});

test('exchange rates are optional', async () => {
  assert.deepEqual(await (await call('/api/rates')).json(), {});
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
