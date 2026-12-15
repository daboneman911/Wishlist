// Fetches a product page and extracts title, image and price.
// Strategy, in order of reliability:
//   1. Shopify product JSON (exact, if the store is on Shopify)
//   2. schema.org JSON-LD Product/Offer data (most big retailers)
//   3. OpenGraph / product meta tags
//   4. schema.org microdata (itemprop="price")
//   5. Site-specific fallbacks (Amazon)

const USER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const MAX_BYTES = 3 * 1024 * 1024;

const TRACKING_PARAMS = /^(utm_|fbclid$|gclid$|gbraid$|wbraid$|mc_|igshid$|ref$|ref_$|_ga$|si$|spm$|share_|tag$|psc$|smid$|pd_rd_|pf_rd_|content-id$|th$|linkCode$|linkId$|ascsubtag$|_encoding$|crid$|sprefix$|qid$|sr$|keywords$|dib|dchild$)/i;

export function normalizeUrl(input) {
  const u = new URL(input.trim());
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) links are supported');
  u.hash = '';
  for (const key of [...u.searchParams.keys()]) {
    if (TRACKING_PARAMS.test(key)) u.searchParams.delete(key);
  }
  // Amazon: collapse any product URL to the canonical /dp/ASIN form.
  if (/(^|\.)amazon\./i.test(u.hostname)) {
    const m = u.pathname.match(/\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})/i);
    if (m) {
      u.pathname = `/dp/${m[1].toUpperCase()}`;
      u.search = '';
    }
  }
  return u.toString();
}

// Pull the first URL out of shared text like "Check this out! https://..."
export function extractUrl(text) {
  if (!text) return null;
  const m = String(text).match(/https?:\/\/[^\s<>"']+/i);
  return m ? m[0].replace(/[),.;!?]+$/, '') : null;
}

export function siteName(url) {
  try {
    return new URL(url).hostname.replace(/^(www|m|smile)\./, '');
  } catch {
    return '';
  }
}

// Display names for stores whose domain doesn't capitalise well on its own.
const KNOWN_MERCHANTS = {
  nike: 'Nike', kith: 'Kith', adidas: 'adidas', newbalance: 'New Balance', amazon: 'Amazon', etsy: 'Etsy', ebay: 'eBay',
  ssense: 'SSENSE', endclothing: 'END.', stockx: 'StockX', goat: 'GOAT', footlocker: 'Foot Locker', jdsports: 'JD Sports',
  finishline: 'Finish Line', dickssportinggoods: "Dick's Sporting Goods", mrporter: 'MR PORTER', 'net-a-porter': 'NET-A-PORTER',
  farfetch: 'Farfetch', nordstrom: 'Nordstrom', bestbuy: 'Best Buy', target: 'Target', walmart: 'Walmart', costco: 'Costco',
  homedepot: 'The Home Depot', lowes: "Lowe's", rei: 'REI', hm: 'H&M', zara: 'Zara', uniqlo: 'UNIQLO', jcrew: 'J.Crew',
  apple: 'Apple', patagonia: 'Patagonia', thenorthface: 'The North Face', converse: 'Converse', vans: 'Vans', asos: 'ASOS',
  urbanoutfitters: 'Urban Outfitters', aritzia: 'Aritzia', lululemon: 'lululemon', supremenewyork: 'Supreme', bape: 'BAPE',
  stussy: 'Stüssy', aimeleondore: 'Aimé Leon Dore', fearofgod: 'Fear of God', sneakersnstuff: 'Sneakersnstuff', ikea: 'IKEA',
  wayfair: 'Wayfair', crateandbarrel: 'Crate & Barrel', 'williams-sonoma': 'Williams Sonoma', sephora: 'Sephora', ulta: 'Ulta Beauty',
  macys: "Macy's", bloomingdales: "Bloomingdale's", saksfifthavenue: 'Saks Fifth Avenue', grailed: 'Grailed', flightclub: 'Flight Club',
};

// "shop.kith.com" -> "kith", "www.amazon.co.uk" -> "amazon"
function domainLabel(hostname) {
  if (/^[\d.]+$|^\[|^localhost$/i.test(hostname)) return hostname; // IP addresses / local testing
  const parts = hostname.toLowerCase().replace(/^www\d?\./, '').split('.');
  if (parts.length >= 3 && /^(co|com|org|net|ac|gov)$/.test(parts[parts.length - 2])) return parts[parts.length - 3];
  return parts.length >= 2 ? parts[parts.length - 2] : parts[0];
}

function cleanSiteName(name, title) {
  if (!name) return null;
  let n = decodeEntities(String(name)).replace(/\s+/g, ' ').trim();
  n = n.replace(/\.(com|co\.uk|net|shop|store)$/i, '').replace(/\s*[|–—-]\s*(official\s+)?(site|store|online store|shop).*$/i, '');
  if (!n || n.length > 40 || (title && n === title)) return null;
  return n;
}

export function merchantFromUrl(url) {
  try {
    const label = domainLabel(new URL(url).hostname);
    return KNOWN_MERCHANTS[label] || label.charAt(0).toUpperCase() + label.slice(1);
  } catch {
    return null;
  }
}

// Best guess at the store's display name for a page.
export function detectMerchant(url, { siteName: pageSiteName, title } = {}) {
  try {
    const label = domainLabel(new URL(url).hostname);
    if (KNOWN_MERCHANTS[label]) return KNOWN_MERCHANTS[label];
  } catch {
    return null;
  }
  return cleanSiteName(pageSiteName, title) || merchantFromUrl(url);
}

// Brands that often lead a product title, keyed by lowercase name -> display name.
const KNOWN_BRANDS = Object.fromEntries(
  [
    'Nike', 'Jordan', 'adidas', 'New Balance', 'ASICS', 'Salomon', 'HOKA', 'On', 'Puma', 'Converse', 'Vans', 'Reebok', 'Saucony',
    'Crocs', 'UGG', 'Timberland', 'Dr. Martens', 'Birkenstock', 'Clarks', 'Mizuno', 'Brooks', 'Under Armour', 'Stüssy', 'Carhartt WIP',
    'Carhartt', 'The North Face', 'Patagonia', "Arc'teryx", 'Supreme', 'BAPE', 'Fear of God', 'Essentials', 'Aimé Leon Dore', 'Kith',
    'Palace', 'Represent', 'Stone Island', 'C.P. Company', 'Moncler', 'Canada Goose', 'Ralph Lauren', 'Polo Ralph Lauren', 'Levi\'s',
    'Champion', 'Uniqlo', 'Apple', 'Sony', 'Samsung', 'Bose', 'Yeezy', 'Maison Margiela', 'Rick Owens', 'Balenciaga', 'Gucci',
    'Prada', 'Off-White', 'Golden Goose', 'Common Projects', 'Veja', 'Autry', 'Onitsuka Tiger', 'Merrell', 'Teva', 'lululemon',
  ].map((b) => [b.toLowerCase(), b])
);
KNOWN_BRANDS['air jordan'] = 'Jordan';
KNOWN_BRANDS['jordan brand'] = 'Jordan';
KNOWN_BRANDS['the north face®'] = 'The North Face';

// Stores that only sell their own brand.
const BRAND_STORES = new Set([
  'nike', 'adidas', 'newbalance', 'converse', 'vans', 'patagonia', 'thenorthface', 'apple', 'stussy', 'aimeleondore', 'fearofgod',
  'bape', 'supremenewyork', 'lululemon', 'uniqlo', 'zara', 'hm', 'jcrew', 'aritzia',
]);

function cleanColor(value) {
  const raw = Array.isArray(value) ? value[0] : value && typeof value === 'object' ? value.name : value;
  if (raw == null || typeof raw === 'object') return null;
  const c = decodeEntities(String(raw)).replace(/\s+/g, ' ').trim();
  return c && c.length <= 60 && !/^(n\/?a|none|default|multi ?colou?r)$/i.test(c) ? c : null;
}

function cleanBrand(name) {
  if (name == null) return null;
  const raw = typeof name === 'object' ? (Array.isArray(name) ? name[0]?.name ?? name[0] : name.name) : name;
  if (raw == null || typeof raw === 'object') return null;
  const n = decodeEntities(String(raw)).replace(/\s+/g, ' ').trim();
  if (!n || n.length > 40 || /^(n\/?a|none|null|undefined|unknown|default|brand)$/i.test(n)) return null;
  return KNOWN_BRANDS[n.toLowerCase()] || n;
}

// Brand guessed from the product title ("Nike Kobe 3…", "Air Jordan 11…") or from a single-brand store's URL.
export function guessBrand(title, url) {
  if (title) {
    const t = decodeEntities(String(title)).toLowerCase();
    const hit = Object.keys(KNOWN_BRANDS)
      .filter((b) => t.startsWith(b) && !/[a-z0-9]/.test(t.charAt(b.length)))
      .sort((a, b) => b.length - a.length)[0];
    if (hit) return KNOWN_BRANDS[hit];
  }
  try {
    const label = domainLabel(new URL(url).hostname);
    if (BRAND_STORES.has(label)) return KNOWN_MERCHANTS[label] || null;
  } catch {
    /* ignore */
  }
  return null;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
function decodeEntities(s) {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z0-9#]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m);
}

const CURRENCY_SYMBOLS = { $: 'USD', '£': 'GBP', '€': 'EUR', '¥': 'JPY', '₹': 'INR', '₩': 'KRW', 'C$': 'CAD', 'A$': 'AUD', 'CA$': 'CAD', 'AU$': 'AUD' };

// Turns "$1,299.99", "1.299,99 €", "1299" or 1299 into a number.
export function parsePrice(value) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  let s = decodeEntities(String(value)).replace(/[^\d.,]/g, '');
  if (!s || !/\d/.test(s)) return null;
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    // Whichever separator comes last is the decimal separator.
    s = lastComma > lastDot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (lastComma >= 0) {
    // "12,99" -> decimal; "1,299" -> thousands.
    const decimals = s.length - lastComma - 1;
    s = decimals === 2 && s.indexOf(',') === lastComma ? s.replace(',', '.') : s.replace(/,/g, '');
  } else if (lastDot >= 0 && s.indexOf('.') !== lastDot) {
    s = s.replace(/\./g, ''); // "1.299.000"
  }
  const n = parseFloat(s);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : null;
}

function guessCurrency(str) {
  if (!str) return null;
  const s = String(str);
  const code = s.match(/\b([A-Z]{3})\b/);
  if (code) return code[1];
  for (const sym of ['CA$', 'AU$', 'C$', 'A$', '£', '€', '¥', '₹', '₩', '$']) {
    if (s.includes(sym)) return CURRENCY_SYMBOLS[sym];
  }
  return null;
}

// ---------- Sizes ----------

const CLOTHING_SIZES = { 'xx-small': 'xxs', 'x-small': 'xs', small: 's', medium: 'm', large: 'l', 'x-large': 'xl', 'xx-large': 'xxl', 'xxx-large': 'xxxl' };

// A comparable form of a size name, so "US 10", "10.0", "M 10 / W 11.5" and "10" all match, as do "Medium" and "M".
export function sizeKey(name) {
  let s = decodeEntities(String(name ?? '')).toLowerCase().trim();
  s = s.replace(/½/g, '.5').split('/')[0];
  s = s.replace(/\b(size|us|men'?s|mens)\b/g, ' ').replace(/^\s*m\s+(?=\d)/, '').trim();
  if (CLOTHING_SIZES[s.replace(/\s+/g, '-')]) return CLOTHING_SIZES[s.replace(/\s+/g, '-')];
  s = s.replace(/[^0-9a-z.]/g, '');
  return s.replace(/^(\d+)\.0$/, '$1');
}

// The offer for one size from a list of variants: { name, price, available, list_price }, or { missing: true }.
export function sizedOffer(variants, size) {
  if (!size || !Array.isArray(variants) || !variants.length) return null;
  const key = sizeKey(size);
  const v = variants.find((x) => sizeKey(x.name) === key);
  return v || { missing: true };
}

const SIZE_OPTION = /size|taille|gr(ö|oe)(ß|ss)e|talla|taglia|maat/i;

// The chosen variant's colour from Shopify product JSON.
function shopifyColor(p, chosen) {
  const names = (p.options || []).map((o) => (typeof o === 'string' ? o : o?.name) || '');
  const idx = names.findIndex((n) => /colou?r|farbe|couleur/i.test(n));
  if (idx < 0 || !chosen) return null;
  return cleanColor(chosen[`option${idx + 1}`] ?? chosen.options?.[idx]);
}

// Sizes from Shopify product JSON, limited to the colour (or other options) of the chosen variant.
function shopifyVariants(p, chosen) {
  const names = (p.options || []).map((o) => (typeof o === 'string' ? o : o?.name) || '');
  let idx = names.findIndex((n) => SIZE_OPTION.test(n));
  if (idx < 0 && names.length === 1 && !/^title$/i.test(names[0])) idx = 0;
  if (idx < 0 || !Array.isArray(p.variants) || p.variants.length < 2) return [];
  const opt = (v, i) => v[`option${i + 1}`] ?? v.options?.[i];
  const sameOtherOptions = (v) => names.every((_, i) => i === idx || !chosen || opt(v, i) === opt(chosen, i));
  const cents = (c) => (typeof c === 'number' ? c / 100 : parsePrice(c));
  return p.variants.filter(sameOtherOptions).map((v) => ({
    name: String(opt(v, idx) ?? v.title ?? '').slice(0, 40),
    price: cents(v.price),
    available: Boolean(v.available),
    list_price: v.compare_at_price ? cents(v.compare_at_price) : null,
  })).filter((v) => v.name);
}

// Sizes from a JSON-LD ProductGroup's variants. Skipped when the variants span several colours.
function ldVariants(product) {
  const list = Array.isArray(product.hasVariant) ? product.hasVariant : [];
  const sized = list.filter((v) => v && typeof v === 'object' && v.size != null);
  if (sized.length < 2) return [];
  const colours = new Set(sized.map((v) => (typeof v.color === 'object' ? v.color?.name : v.color) || ''));
  if (colours.size > 1) return [];
  return sized.map((v) => {
    const offer = offerPrice(v.offers);
    const size = typeof v.size === 'object' ? v.size.name ?? v.size.value : v.size;
    return { name: String(size ?? '').slice(0, 40), price: offer?.price ?? null, available: offer ? offer.available !== false : false, list_price: offer?.listPrice ?? null };
  }).filter((v) => v.name);
}

// ---------- Product codes (used to recognise the same product at different stores) ----------

// Nike/Jordan-style codes: "DD1391-100", "555088-134".
const STYLE_CODE = /\b([A-Z]{2}\d{4}|\d{6})-(\d{3})\b/gi;
const STYLE_CODE_LETTERS = /\b([A-Z]{2}\d{4})-(\d{3})\b/gi;

function gtinCode(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (![8, 12, 13, 14].includes(digits.length) || /^0+$/.test(digits)) return null;
  return `gtin:${digits.padStart(14, '0')}`;
}

// Turns the identifiers found on a page into a list of comparable codes:
// barcodes (gtin:…), manufacturer part numbers (mpn:…) and style codes (style:…).
export function productCodes({ gtins = [], mpns = [], skus = [], title, url } = {}) {
  const out = new Set();
  for (const g of gtins) {
    const c = gtinCode(g);
    if (c) out.add(c);
  }
  const styleFrom = (text, re = STYLE_CODE) => {
    for (const m of String(text ?? '').matchAll(re)) out.add(`style:${m[1].toUpperCase()}-${m[2]}`);
  };
  for (const m of mpns) {
    const v = String(m ?? '').trim().toUpperCase();
    if (/^[A-Z0-9][A-Z0-9-]{3,29}$/.test(v) && /\d/.test(v) && !/^0+$/.test(v)) out.add(`mpn:${v}`);
    styleFrom(v);
  }
  for (const s of skus) styleFrom(s);
  styleFrom(title);
  try {
    // Only the letter form in URLs: six-digit numbers there are usually a store's own product ids.
    styleFrom(decodeURIComponent(new URL(url).pathname), STYLE_CODE_LETTERS);
  } catch {
    /* ignore */
  }
  return [...out].slice(0, 60);
}

// Collects gtin/mpn/sku values from a JSON-LD product, its offers and its variants.
function ldIdentifiers(product, ids = { gtins: [], mpns: [], skus: [] }, depth = 0) {
  if (!product || typeof product !== 'object' || depth > 4) return ids;
  if (Array.isArray(product)) {
    product.forEach((p) => ldIdentifiers(p, ids, depth + 1));
    return ids;
  }
  for (const key of ['gtin', 'gtin8', 'gtin12', 'gtin13', 'gtin14', 'isbn']) {
    if (product[key] != null) ids.gtins.push(...[product[key]].flat());
  }
  if (product.mpn != null) ids.mpns.push(...[product.mpn].flat());
  if (product.sku != null) ids.skus.push(...[product.sku].flat());
  for (const key of ['offers', 'hasVariant', 'model']) {
    if (product[key] && typeof product[key] === 'object') ldIdentifiers(product[key], ids, depth + 1);
  }
  return ids;
}

// ---------- HTML helpers (regex-based; good enough for meta extraction) ----------

function attr(tag, name) {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? decodeEntities(m[2] ?? m[3] ?? m[4] ?? '').trim() : null;
}

function metaTags(html) {
  const out = {};
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    const key = (attr(tag, 'property') || attr(tag, 'name') || attr(tag, 'itemprop') || '').toLowerCase();
    const content = attr(tag, 'content');
    if (key && content != null && !(key in out)) out[key] = content;
  }
  return out;
}

function jsonLdBlocks(html) {
  const blocks = [];
  const re = /<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    const raw = m[1].trim().replace(/^<!--|-->$/g, '');
    try {
      blocks.push(JSON.parse(raw));
    } catch {
      // Some sites emit invalid JSON (control chars); try a light cleanup.
      try {
        blocks.push(JSON.parse(raw.replace(/[\u0000-\u001f]+/g, ' ')));
      } catch {
        /* ignore */
      }
    }
  }
  return blocks;
}

function hasType(node, type) {
  const t = node?.['@type'];
  return Array.isArray(t) ? t.some((x) => String(x).toLowerCase() === type) : String(t).toLowerCase() === type;
}

function findProducts(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    node.forEach((n) => findProducts(n, out));
    return out;
  }
  if (hasType(node, 'product') || hasType(node, 'productgroup')) out.push(node);
  for (const key of ['@graph', 'mainEntity', 'itemListElement', 'item']) {
    if (node[key]) findProducts(node[key], out);
  }
  return out;
}

function firstImage(img) {
  if (!img) return null;
  if (typeof img === 'string') return img;
  if (Array.isArray(img)) return firstImage(img[0]);
  return img.url || img.contentUrl || null;
}

function offerPrice(offers) {
  if (!offers) return null;
  const list = Array.isArray(offers) ? offers : [offers];
  const candidates = [];
  for (const o of list) {
    if (!o || typeof o !== 'object') continue;
    const currency = o.priceCurrency || o.priceSpecification?.priceCurrency || null;
    const spec = Array.isArray(o.priceSpecification) ? o.priceSpecification[0] : o.priceSpecification;
    const specs = [o.priceSpecification].flat().filter((x) => x && typeof x === 'object');
    // The store's regular price, shown crossed out next to a sale price.
    const listSpec = specs.find((x) => /ListPrice|StrikethroughPrice|MSRP|SRP/i.test(x.priceType || ''));
    const saleSpec = specs.find((x) => !/ListPrice|StrikethroughPrice|MSRP|SRP/i.test(x.priceType || ''));
    const price = parsePrice(o.price ?? o.lowPrice ?? saleSpec?.price ?? (listSpec ? null : spec?.price));
    const listPrice = parsePrice(listSpec?.price) ?? null;
    if (price) candidates.push({ price, currency, listPrice, available: !/OutOfStock|SoldOut|Discontinued/i.test(o.availability || '') });
    if (o.offers) {
      const nested = offerPrice(o.offers);
      if (nested) candidates.push(nested);
    }
  }
  if (!candidates.length) return null;
  // Prefer in-stock offers, then the lowest price.
  const inStock = candidates.filter((c) => c.available !== false);
  const pool = inStock.length ? inStock : candidates;
  return pool.reduce((a, b) => (b.price < a.price ? b : a));
}

function fromJsonLd(html) {
  for (const product of findProducts(jsonLdBlocks(html))) {
    let offer = offerPrice(product.offers);
    if (!offer && Array.isArray(product.hasVariant)) {
      offer = offerPrice(product.hasVariant.map((v) => v.offers).flat().filter(Boolean));
    }
    const seller = [product.offers].flat().find((o) => o?.seller?.name)?.seller?.name;
    const result = {
      siteName: seller ? String(seller) : null,
      brand: cleanBrand(product.brand) || cleanBrand(product.manufacturer),
      title: product.name ? decodeEntities(String(product.name)) : null,
      image: firstImage(product.image),
      price: offer?.price ?? null,
      currency: offer?.currency ?? null,
      listPrice: offer?.listPrice ?? null,
      available: offer?.available,
      color: cleanColor(product.color),
      variants: ldVariants(product),
      ids: ldIdentifiers(product),
      source: 'json-ld',
    };
    if (result.price || result.title) return result;
  }
  return null;
}

function fromMeta(html) {
  const meta = metaTags(html);
  const price = parsePrice(
    meta['product:price:amount'] ?? meta['og:price:amount'] ?? meta['product:sale_price:amount'] ?? meta['price'] ?? meta['twitter:data1']
  );
  return {
    title: meta['og:title'] || meta['twitter:title'] || null,
    siteName: meta['og:site_name'] || meta['application-name'] || meta['apple-mobile-web-app-title'] || null,
    brand: cleanBrand(meta['product:brand'] || meta['og:brand'] || meta['brand']),
    image: meta['og:image'] || meta['og:image:secure_url'] || meta['twitter:image'] || null,
    metaIds: {
      gtins: [meta['product:upc'], meta['product:ean'], meta['product:gtin'], meta['gtin13'], meta['gtin'], meta['og:upc']].filter(Boolean),
      mpns: [meta['product:mfr_part_no'], meta['mpn']].filter(Boolean),
      skus: [meta['product:retailer_item_id'], meta['product:sku'], meta['sku']].filter(Boolean),
    },
    price,
    listPrice: parsePrice(meta['product:original_price:amount'] ?? meta['og:original_price:amount']),
    color: cleanColor(meta['product:color'] ?? meta['og:color']),
    currency:
      meta['product:price:currency'] || meta['og:price:currency'] || meta['pricecurrency'] || (price ? guessCurrency(meta['twitter:data1']) : null),
    source: 'meta',
  };
}

function fromMicrodata(html) {
  const tag = html.match(/<[^>]+itemprop\s*=\s*["']price["'][^>]*>([^<]*)/i);
  if (!tag) return null;
  const price = parsePrice(attr(tag[0], 'content') ?? tag[1]);
  const curTag = html.match(/<[^>]+itemprop\s*=\s*["']priceCurrency["'][^>]*>/i);
  return price ? { price, currency: curTag ? attr(curTag[0], 'content') : guessCurrency(tag[1]), source: 'microdata' } : null;
}

function fromAmazon(html) {
  const out = { source: 'amazon' };
  const title = html.match(/<span[^>]*id=["']productTitle["'][^>]*>([\s\S]*?)<\/span>/i);
  if (title) out.title = decodeEntities(title[1].replace(/\s+/g, ' ').trim());
  const img = html.match(/<img[^>]*id=["']landingImage["'][^>]*>/i);
  if (img) out.image = attr(img[0], 'data-old-hires') || attr(img[0], 'src');
  // Price block near the buy box; a-offscreen holds the full formatted price.
  const block =
    html.match(/id=["'](?:corePriceDisplay_desktop_feature_div|corePrice_feature_div|corePrice_desktop|apex_desktop|apex_offerDisplay_mobile|corePriceDisplay_mobile_feature_div)["'][\s\S]{0,6000}/i)?.[0] ||
    html;
  const off = block.match(/<span class=["']a-offscreen["']>([^<]+)<\/span>/i);
  const amount = html.match(/"priceAmount"\s*:\s*([\d.]+)/);
  const legacy = html.match(/id=["'](?:priceblock_ourprice|priceblock_dealprice|priceblock_saleprice)["'][^>]*>([^<]+)/i);
  const raw = off?.[1] || legacy?.[1];
  out.price = parsePrice(raw) ?? parsePrice(amount?.[1]);
  out.currency = guessCurrency(raw) || html.match(/"currencyCode"\s*:\s*"([A-Z]{3})"/)?.[1] || null;
  // "List Price" / "Typical price", shown struck through.
  const strike = block.match(/data-a-strike=["']true["'][^>]*>\s*<span class=["']a-offscreen["']>([^<]+)<\/span>/i);
  out.listPrice = parsePrice(strike?.[1]);
  return out;
}

async function fromShopify(url, fetchImpl) {
  const u = new URL(url);
  if (!/\/products\/[^/]+/.test(u.pathname)) return null;
  const variant = u.searchParams.get('variant');
  u.pathname = u.pathname.replace(/\/$/, '') + '.js';
  u.search = '';
  const res = await fetchImpl(u, { headers: { 'user-agent': USER_AGENT, accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) return null;
  const p = await res.json();
  const v = (variant && p.variants?.find((x) => String(x.id) === variant)) || p.variants?.find((x) => x.available) || p.variants?.[0];
  const cents = v?.price ?? p.price;
  const compare = v?.compare_at_price ?? p.compare_at_price;
  return {
    title: p.title || null,
    image: p.featured_image ? (p.featured_image.startsWith('//') ? 'https:' + p.featured_image : p.featured_image) : null,
    price: typeof cents === 'number' ? cents / 100 : parsePrice(cents),
    available: v?.available ?? p.available,
    listPrice: compare ? (typeof compare === 'number' ? compare / 100 : parsePrice(compare)) : null,
    color: shopifyColor(p, v),
    variants: shopifyVariants(p, v),
    brand: cleanBrand(p.vendor),
    ids: {
      gtins: (p.variants || []).map((x) => x.barcode).filter(Boolean),
      mpns: [],
      skus: (p.variants || []).map((x) => x.sku).filter(Boolean),
    },
    source: 'shopify',
  };
}

function titleTag(html) {
  const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? decodeEntities(m[1].replace(/\s+/g, ' ').trim()) : null;
}

function absolutize(src, base) {
  if (!src) return null;
  try {
    return new URL(src, base).toString();
  } catch {
    return null;
  }
}

// Combine extracted fields: earlier sources win for each field.
function merge(...parts) {
  const out = {};
  for (const p of parts) {
    if (!p) continue;
    for (const [k, v] of Object.entries(p)) {
      if (v != null && v !== '' && !(Array.isArray(v) && !v.length) && out[k] == null) out[k] = v;
    }
  }
  return out;
}

// Regular price from a page's embedded app data, e.g. Nike's {"prices":{"currentPrice":86.97,"initialPrice":145}}.
// Pages also carry recommended products, so prefer the block after "selectedProduct", then one matching the page price.
function embeddedListPrice(html, price) {
  const blocks = [];
  for (const m of html.matchAll(/"prices"\s*:\s*(\{[^{}]{0,600}\})/g)) {
    try {
      const p = JSON.parse(m[1]);
      const current = parsePrice(p.currentPrice ?? p.salePrice);
      const initial = parsePrice(p.initialPrice ?? p.fullPrice ?? p.listPrice);
      if (current && initial && initial > current) blocks.push({ at: m.index, current, initial });
    } catch {
      /* not JSON */
    }
  }
  const selected = html.indexOf('"selectedProduct"');
  const pick =
    (selected >= 0 && blocks.find((b) => b.at > selected && (!price || b.current === price))) || blocks.find((b) => b.current === price);
  return pick?.initial ?? null;
}

export function extractFromHtml(html, url) {
  const isAmazon = /(^|\.)amazon\./i.test(new URL(url).hostname);
  const parts = [fromJsonLd(html), isAmazon ? fromAmazon(html) : null, fromMeta(html), fromMicrodata(html)];
  // Track which source provided the price.
  const priceSource = parts.find((p) => p?.price)?.source ?? null;
  const data = merge(...parts, { title: titleTag(html) });
  data.source = priceSource;
  const ids = { gtins: [], mpns: [], skus: [] };
  for (const p of parts) {
    for (const src of [p?.ids, p?.metaIds]) {
      if (src) for (const k of Object.keys(ids)) ids[k].push(...(src[k] || []));
    }
  }
  delete data.ids;
  delete data.metaIds;
  data.codes = productCodes({ ...ids, title: data.title, url });
  data.merchant = detectMerchant(url, data);
  delete data.siteName;
  data.brand ??= guessBrand(data.title, url);
  data.image = absolutize(data.image, url);
  if (!data.listPrice && data.price) data.listPrice = embeddedListPrice(html, data.price);
  // Nike and similar apps describe the colour in their page data, e.g. "colorDescription":"Black/White".
  if (!data.color) {
    const selected = Math.max(0, html.indexOf('"selectedProduct"'));
    data.color = cleanColor(html.slice(selected).match(/"colorDescription"\s*:\s*"([^"]{1,60})"/)?.[1]);
  }
  if (!data.currency && data.price) data.currency = guessCurrency(html.match(/"priceCurrency"\s*:\s*"([A-Z]{3})"/)?.[1]);
  return data;
}

async function readLimited(res) {
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size > MAX_BYTES) {
      reader.cancel();
      break;
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function scrape(url, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(url, {
    redirect: 'follow',
    headers: {
      'user-agent': USER_AGENT,
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
    },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Site responded with HTTP ${res.status}`);
  const finalUrl = res.url || url;
  const html = await readLimited(res);
  const data = extractFromHtml(html, finalUrl);

  if (/cdn\.shopify\.com|Shopify\.theme|shopify-section/i.test(html)) {
    try {
      const shop = await fromShopify(finalUrl, fetchImpl);
      if (shop?.price) {
        data.price = shop.price;
        data.source = 'shopify';
        data.title ??= shop.title;
        data.image ??= shop.image;
        data.available = shop.available ?? data.available;
        data.listPrice = shop.listPrice;
        if (shop.variants.length) data.variants = shop.variants;
        if (shop.color) data.color = shop.color;
        if (shop.brand) data.brand = shop.brand;
        data.codes = [...new Set([...(data.codes || []), ...productCodes({ ...shop.ids, url: finalUrl })])].slice(0, 60);
        data.currency ??= html.match(/Shopify\.currency\s*=\s*\{"active":"([A-Z]{3})"/)?.[1] || null;
      }
    } catch {
      /* fall back to HTML data */
    }
  }

  if (!data.price && /captcha|robot check|access denied|are you a human/i.test(html.slice(0, 20000))) {
    data.blocked = true;
  }
  return data;
}
