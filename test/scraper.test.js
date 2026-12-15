import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePrice, normalizeUrl, extractUrl, extractFromHtml, detectMerchant, merchantFromUrl, guessBrand, productCodes, sizeKey } from '../src/scraper.js';

test('parsePrice handles common formats', () => {
  assert.equal(parsePrice('$1,299.99'), 1299.99);
  assert.equal(parsePrice('1.299,99 €'), 1299.99);
  assert.equal(parsePrice('12,99'), 12.99);
  assert.equal(parsePrice('1,299'), 1299);
  assert.equal(parsePrice('£45'), 45);
  assert.equal(parsePrice(19.5), 19.5);
  assert.equal(parsePrice('0'), null);
  assert.equal(parsePrice('Free'), null);
  assert.equal(parsePrice(null), null);
});

test('normalizeUrl strips tracking and canonicalises Amazon', () => {
  assert.equal(
    normalizeUrl('https://shop.example.com/p/123?utm_source=x&color=red&fbclid=abc#reviews'),
    'https://shop.example.com/p/123?color=red'
  );
  assert.equal(
    normalizeUrl('https://www.amazon.com/Some-Product-Name/dp/b0abc12345/ref=sr_1_3?keywords=x&qid=1'),
    'https://www.amazon.com/dp/B0ABC12345'
  );
  assert.throws(() => normalizeUrl('javascript:alert(1)'));
});

test('extractUrl finds a link in shared text', () => {
  assert.equal(extractUrl('Look at this! https://example.com/item/9. So cool'), 'https://example.com/item/9');
  assert.equal(extractUrl('no link here'), null);
});

test('extracts from JSON-LD Product', () => {
  const html = `<html><head><title>Page</title>
    <script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"WebPage"},
      {"@type":"Product","name":"Trail Shoe &amp; Co","image":["/img/shoe.jpg"],
       "offers":[{"@type":"Offer","price":"129.00","priceCurrency":"USD","availability":"https://schema.org/InStock"},
                 {"@type":"Offer","price":"99.00","priceCurrency":"USD","availability":"https://schema.org/OutOfStock"}]}]}
    </script></head></html>`;
  const d = extractFromHtml(html, 'https://shop.example.com/shoe');
  assert.equal(d.title, 'Trail Shoe & Co');
  assert.equal(d.price, 129);
  assert.equal(d.currency, 'USD');
  assert.equal(d.image, 'https://shop.example.com/img/shoe.jpg');
  assert.equal(d.source, 'json-ld');
});

test('extracts from AggregateOffer', () => {
  const html = `<script type="application/ld+json">{"@type":"Product","name":"Lamp","offers":{"@type":"AggregateOffer","lowPrice":"49.5","priceCurrency":"EUR"}}</script>`;
  const d = extractFromHtml(html, 'https://x.example/lamp');
  assert.equal(d.price, 49.5);
  assert.equal(d.currency, 'EUR');
});

test('falls back to OpenGraph meta tags', () => {
  const html = `<meta property="og:title" content="Desk Chair"><meta property="og:image" content="https://cdn.example/c.jpg">
    <meta property="product:price:amount" content="249.00"><meta property="product:price:currency" content="GBP">`;
  const d = extractFromHtml(html, 'https://x.example/chair');
  assert.deepEqual([d.title, d.price, d.currency, d.source], ['Desk Chair', 249, 'GBP', 'meta']);
});

test('falls back to microdata', () => {
  const html = `<title>Mug | Store</title><span itemprop="price" content="14.99">$14.99</span><meta itemprop="priceCurrency" content="USD">`;
  const d = extractFromHtml(html, 'https://x.example/mug');
  assert.equal(d.price, 14.99);
  assert.equal(d.title, 'Mug | Store');
});

test('extracts Amazon buy-box price', () => {
  const html = `<span id="productTitle">   Noise Cancelling Headphones   </span>
    <img id="landingImage" data-old-hires="https://m.media-amazon.com/h.jpg" src="x.jpg">
    <div id="corePriceDisplay_desktop_feature_div"><span class="a-price"><span class="a-offscreen">$278.00</span></span></div>`;
  const d = extractFromHtml(html, 'https://www.amazon.com/dp/B0ABC12345');
  assert.equal(d.title, 'Noise Cancelling Headphones');
  assert.equal(d.price, 278);
  assert.equal(d.currency, 'USD');
  assert.equal(d.image, 'https://m.media-amazon.com/h.jpg');
});

test('detects merchant names', () => {
  assert.equal(merchantFromUrl('https://www.nike.com/t/air-max-90/DM0029-100'), 'Nike');
  assert.equal(merchantFromUrl('https://kith.com/products/kh123'), 'Kith');
  assert.equal(merchantFromUrl('https://www.amazon.co.uk/dp/B0ABC12345'), 'Amazon');
  assert.equal(merchantFromUrl('https://shop.coolbrand.com/p/1'), 'Coolbrand');
  // Known stores win over the page's own site name.
  assert.equal(detectMerchant('https://www.nike.com/t/x', { siteName: 'Nike.com' }), 'Nike');
  // Otherwise the page's og:site_name is used, cleaned up.
  assert.equal(detectMerchant('https://www.someshop.com/p', { siteName: 'Some Shop | Official Site' }), 'Some Shop');
  assert.equal(detectMerchant('https://www.someshop.com/p', { siteName: 'Some Shop.com' }), 'Some Shop');
});

test('extractFromHtml reports merchant from og:site_name', () => {
  const html = `<meta property="og:site_name" content="Aimé Leon Dore"><meta property="og:title" content="Wool Coat">
    <meta property="product:price:amount" content="650">`;
  assert.equal(extractFromHtml(html, 'https://www.aimeleondore.com/products/coat').merchant, 'Aimé Leon Dore');
  assert.equal(extractFromHtml(html.replace('Aimé Leon Dore', 'Tiny Label Co'), 'https://tinylabel.example/p').merchant, 'Tiny Label Co');
});

test('detects brand from JSON-LD, meta, title and single-brand stores', () => {
  const ld = (brand) =>
    `<script type="application/ld+json">${JSON.stringify({ '@type': 'Product', name: 'Kobe 3', brand, offers: { price: 200 } })}</script>`;
  assert.equal(extractFromHtml(ld({ '@type': 'Brand', name: 'NIKE' }), 'https://kith.com/products/x').brand, 'Nike');
  assert.equal(extractFromHtml(ld('Jordan'), 'https://kith.com/products/x').brand, 'Jordan');
  assert.equal(extractFromHtml(ld([{ name: 'New Balance' }]), 'https://kith.com/products/x').brand, 'New Balance');
  assert.equal(
    extractFromHtml('<meta property="product:brand" content="Salomon"><meta property="og:price:amount" content="150">', 'https://shop.example/p').brand,
    'Salomon'
  );
  assert.equal(guessBrand('Nike Kobe 3 Low Protro - Total Orange', 'https://kith.com/products/x'), 'Nike');
  assert.equal(guessBrand('Air Jordan 11 Retro OG', 'https://shop.example/p'), 'Jordan');
  assert.equal(guessBrand('Online Exclusive Tee', 'https://shop.example/p'), null);
  assert.equal(guessBrand('Onitsuka Tiger Mexico 66', 'https://shop.example/p'), 'Onitsuka Tiger');
  assert.equal(guessBrand('Something', 'https://www.nike.com/t/x'), 'Nike');
});

test('finds product codes for matching the same item at other stores', () => {
  // Barcodes from the product and its variants; style codes from the SKU, title and URL.
  const html = `<script type="application/ld+json">${JSON.stringify({
    '@type': 'ProductGroup',
    name: 'Nike Dunk Low Retro',
    sku: 'DD1391-100-10',
    hasVariant: [
      { '@type': 'Product', gtin13: '0195243220191', offers: { price: 115, priceCurrency: 'USD' } },
      { '@type': 'Product', gtin: '195243220207', offers: { price: 115, priceCurrency: 'USD' } },
    ],
  })}</script>`;
  const d = extractFromHtml(html, 'https://kith.com/products/dunk-low');
  assert.ok(d.codes.includes('style:DD1391-100'));
  assert.ok(d.codes.includes('gtin:00195243220191'));
  assert.ok(d.codes.includes('gtin:00195243220207'), 'a 12-digit UPC is padded to match the 13-digit form');

  assert.deepEqual(productCodes({ url: 'https://www.nike.com/t/dunk-low-retro-mens-shoes-76KnBL/dd1391-100' }), ['style:DD1391-100']);
  assert.deepEqual(productCodes({ title: 'Air Jordan 1 Retro High OG 555088-134' }), ['style:555088-134']);
  // Six-digit numbers in URLs are usually store ids, not style codes.
  assert.deepEqual(productCodes({ url: 'https://shop.example/item/123456-789' }), []);
  assert.deepEqual(productCodes({ gtins: ['0000000000000', '123'], mpns: ['n/a', 'WH-1000XM5'] }), ['mpn:WH-1000XM5']);
});

test('finds the store\'s regular price when an item is on sale', () => {
  const ld = `<script type="application/ld+json">${JSON.stringify({
    '@type': 'Product', name: 'Jacket',
    offers: { '@type': 'Offer', price: 140, priceCurrency: 'USD',
      priceSpecification: [{ '@type': 'UnitPriceSpecification', priceType: 'https://schema.org/StrikethroughPrice', price: 200 }] },
  })}</script>`;
  assert.deepEqual([extractFromHtml(ld, 'https://shop.example/j').price, extractFromHtml(ld, 'https://shop.example/j').listPrice], [140, 200]);
  const amazon = `<span id="productTitle">Headphones</span><div id="corePriceDisplay_desktop_feature_div">
    <span class="a-price"><span class="a-offscreen">$248.00</span></span>
    <span class="a-price a-text-price" data-a-strike="true"><span class="a-offscreen">$349.99</span></span></div>`;
  const a = extractFromHtml(amazon, 'https://www.amazon.com/dp/B0ABC12345');
  assert.deepEqual([a.price, a.listPrice], [248, 349.99]);
});

test('reads sizes from a JSON-LD product group and matches size names', () => {
  const variant = (size, price, stock) => ({ '@type': 'Product', size, color: 'Black', offers: { price, priceCurrency: 'USD', availability: `https://schema.org/${stock}` } });
  const html = `<script type="application/ld+json">${JSON.stringify({
    '@type': 'ProductGroup', name: 'Boot', hasVariant: [variant('9', 180, 'InStock'), variant('10', 180, 'OutOfStock')],
  })}</script>`;
  assert.deepEqual(extractFromHtml(html, 'https://shop.example/b').variants.map((v) => [v.name, v.available]), [['9', true], ['10', false]]);
  for (const [a, b] of [['US 10', '10'], ['10.0', '10'], ['M 10 / W 11.5', '10'], ['Medium', 'M'], ['X-Large', 'XL'], ['10½', '10.5']]) {
    assert.equal(sizeKey(a), sizeKey(b), `${a} = ${b}`);
  }
  assert.notEqual(sizeKey('UK 9'), sizeKey('US 9'));
});

test('finds the regular price in embedded app data (Nike)', () => {
  const rec = '"pdpUrl":{"path":"/t/other/IO4556-200"},"prices":{"currency":"USD","currentPrice":86.97,"initialPrice":120}';
  const own = '"selectedProduct":{"pdpUrl":{"path":"/t/air-baltoro/IH4450-200"},"prices":{"currency":"USD","currentPrice":86.97,"initialPrice":145,"discountPercentage":40}}';
  const ld = `<script type="application/ld+json">{"@type":"Product","name":"Nike Air Baltoro SP","offers":{"price":86.97,"priceCurrency":"USD"}}</script>`;
  const d = extractFromHtml(`${ld}<script>${rec},${own}</script>`, 'https://www.nike.com/t/air-baltoro/IH4450-200');
  assert.deepEqual([d.price, d.listPrice], [86.97, 145], 'the selected product, not a recommendation');
  assert.equal(extractFromHtml(`${ld}<script>{"prices":{"currentPrice":86.97,"initialPrice":86.97}}</script>`, 'https://x.example/p').listPrice ?? null, null);
});

test('finds the item colour', () => {
  const ld = `<script type="application/ld+json">{"@type":"Product","name":"Tee","color":"Heather Grey","offers":{"price":40}}</script>`;
  assert.equal(extractFromHtml(ld, 'https://shop.example/t').color, 'Heather Grey');
  const nike = `<meta property="og:title" content="Windrunner"><meta property="product:price:amount" content="90">
    <script>{"colorDescription":"Pink"},{"selectedProduct":{"colorDescription":"Black/Summit White"}}</script>`;
  assert.equal(extractFromHtml(nike, 'https://www.nike.com/t/x').color, 'Black/Summit White', 'the selected product, not a recommendation');
});
