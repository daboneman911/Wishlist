const $ = (sel, el = document) => el.querySelector(sel);
let items = [];
let view = 'wishlist'; // or 'purchased'
let editing = null;
let menuTarget = null; // { entry, item, single } for the open ⋯ menu
let rates = {}; // exchange rates from /api/rates: { base, rates: { USD: 1.08, … } }
const pendingDeletes = new Map(); // id -> timer (removals waiting out the Undo window)

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    showLogin();
    throw new Error(data.error || 'Not signed in');
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function money(price, currency) {
  if (price == null) return '—';
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency || 'USD' }).format(price);
  } catch {
    return `${price.toFixed(2)} ${currency || ''}`;
  }
}

function timeAgo(sqlDate) {
  if (!sqlDate) return 'never';
  const secs = (Date.now() - new Date(sqlDate.replace(' ', 'T') + 'Z')) / 1000;
  if (secs < 60) return 'just now';
  for (const [name, s] of [['day', 86400], ['hour', 3600], ['minute', 60]]) {
    if (secs >= s) {
      const n = Math.floor(secs / s);
      return `${n} ${name}${n > 1 ? 's' : ''} ago`;
    }
  }
}

// Takes a database date ("2026-12-14 10:00:00", UTC) or a timestamp in milliseconds.
function shortDate(when) {
  if (!when) return '';
  const d = typeof when === 'number' ? new Date(when) : new Date(when.replace(' ', 'T') + 'Z');
  const opts = { month: 'short', day: 'numeric' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString(undefined, opts);
}

let toastTimer;
function toast(message, { error = false, undo = null, ms = 5000 } = {}) {
  const el = $('#toast');
  $('.msg', el).textContent = message;
  el.className = error ? 'error' : '';
  const btn = $('.undo', el);
  btn.hidden = !undo;
  btn.onclick = () => {
    el.hidden = true;
    undo?.();
  };
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}

function sparkline(svg, history) {
  svg.innerHTML = '';
  if (history.length < 2) {
    svg.style.display = 'none';
    return;
  }
  svg.style.display = '';
  const prices = history.map((h) => h.price);
  const min = Math.min(...prices);
  const range = Math.max(...prices) - min || 1;
  const ns = 'http://www.w3.org/2000/svg';
  const line = document.createElementNS(ns, 'polyline');
  line.setAttribute('points', prices.map((p, i) => `${(i / (prices.length - 1)) * 100},${22 - ((p - min) / range) * 20}`).join(' '));
  line.setAttribute('vector-effect', 'non-scaling-stroke');
  const title = document.createElementNS(ns, 'title');
  title.textContent = history.map((h) => `${h.checked_at.slice(0, 10)}: ${money(h.price, h.currency)}`).join('\n');
  svg.append(line, title);
}

const visibleItems = () => items.filter((i) => !pendingDeletes.has(i.id));

// Converts between currencies with the server's exchange rates; null when a rate is missing.
function convert(amount, from, to) {
  if (amount == null) return null;
  if (!from || !to || from === to) return amount;
  const r = rates.rates;
  if (!r?.[from] || !r?.[to]) return null;
  return (amount / r[from]) * r[to];
}

// One entry per product: an item on its own, or the links to the same product at several stores.
function makeEntry(members) {
  members.sort((a, b) => a.id - b.id);
  const primary = members[0];
  const currency = primary.currency || members.find((m) => m.currency)?.currency || 'USD';
  const values = new Map(members.map((m) => [m.id, m.price != null ? convert(m.price, m.currency || currency, currency) : null]));
  const comparable = members.filter((m) => values.get(m.id) != null);
  const inStock = comparable.filter((m) => m.available !== 0);
  const pool = inStock.length ? inStock : comparable;
  const best = pool.reduce((a, b) => (values.get(b.id) < values.get(a.id) ? b : a), pool[0]) || primary;
  return {
    key: primary.group_id != null ? `g${primary.group_id}` : `i${primary.id}`,
    members,
    primary,
    best,
    currency,
    values,
    price: values.get(best.id) ?? null,
    grouped: members.length > 1,
  };
}

function entries() {
  const groups = new Map();
  for (const i of visibleItems()) {
    const key = i.group_id != null ? `g${i.group_id}` : `i${i.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(i);
  }
  return [...groups.values()].map(makeEntry);
}

const inView = (e) => (view === 'purchased' ? Boolean(e.primary.purchased_at) : !e.primary.purchased_at);
const namesOf = (e, key) => [...new Set(e.members.map((m) => m[key]).filter(Boolean))];

// ---------- Sizes, sales and lows ----------

const CLOTHING_SIZES = { 'xx-small': 'xxs', 'x-small': 'xs', small: 's', medium: 'm', large: 'l', 'x-large': 'xl', 'xx-large': 'xxl', 'xxx-large': 'xxxl' };
const SIZE_ORDER = ['xxs', 'xs', 's', 'm', 'l', 'xl', 'xxl', 'xxxl'];
// Same rules as the server's sizeKey(): "US 10", "10.0" and "M 10 / W 11.5" all match "10".
function sizeKey(name) {
  let s = String(name ?? '').toLowerCase().trim();
  s = s.replace(/½/g, '.5').split('/')[0];
  s = s.replace(/\b(size|us|men'?s|mens)\b/g, ' ').replace(/^\s*m\s+(?=\d)/, '').trim();
  const word = s.replace(/\s+/g, '-');
  if (CLOTHING_SIZES[word]) return CLOTHING_SIZES[word];
  return s.replace(/[^0-9a-z.]/g, '').replace(/^(\d+)\.0$/, '$1');
}
const variantsOf = (m) => {
  try {
    return JSON.parse(m.variants || '[]');
  } catch {
    return [];
  }
};
const variantFor = (m, size) => variantsOf(m).find((v) => sizeKey(v.name) === sizeKey(size));

// Every size listed at any of the product's stores, in size order.
function sizeChoices(entry) {
  const sizes = new Map();
  for (const m of entry.members) {
    for (const v of variantsOf(m)) {
      const key = sizeKey(v.name);
      if (!key) continue;
      const s = sizes.get(key) || { name: v.name, key, stores: 0, inStock: 0 };
      s.stores++;
      if (v.available) s.inStock++;
      sizes.set(key, s);
    }
  }
  const rank = (k) => (SIZE_ORDER.includes(k) ? SIZE_ORDER.indexOf(k) : Infinity);
  return [...sizes.values()].sort((a, b) => {
    const na = parseFloat(a.key), nb = parseFloat(b.key);
    if (!isNaN(na) && !isNaN(nb)) return na - nb;
    return rank(a.key) - rank(b.key) || a.key.localeCompare(b.key);
  });
}

// Percent off the store's regular price, when it's a real sale (5% or more).
function salePercent(m) {
  if (!m?.list_price || !m.price || m.list_price <= m.price) return null;
  const pct = Math.round((1 - m.price / m.list_price) * 100);
  return pct >= 5 ? pct : null;
}

// True when the price is the lowest it has been, and it has been higher before.
function isLowest(m) {
  const prices = (m?.history || []).map((h) => h.price);
  return m?.price != null && prices.length >= 2 && m.price <= Math.min(...prices) && Math.max(...prices) > m.price;
}

function addBadges(row, m) {
  const pct = salePercent(m);
  if (pct) {
    const b = document.createElement('span');
    b.className = 'badge sale';
    b.textContent = `${pct}% off`;
    b.title = `Regular price ${money(m.list_price, m.currency)}`;
    row.append(b);
  }
  if (isLowest(m)) {
    const b = document.createElement('span');
    b.className = 'badge low';
    b.textContent = 'Lowest price yet';
    row.append(b);
  }
}

// Why a store's price is missing or unusable, in a few words.
function storeNote(m) {
  if (m.status === 'pending') return 'checking…';
  if (m.size && variantsOf(m).length) {
    const v = variantFor(m, m.size);
    if (!v) return `size ${m.size} not listed`;
    if (!v.available) return `size ${m.size} sold out`;
  }
  if (m.available === 0) return 'out of stock';
  if (m.price == null) return m.status === 'blocked' ? 'blocked' : 'no price';
  const pct = salePercent(m);
  return pct ? `${pct}% off` : '';
}

const sqlTime = (d) => (d ? new Date(d.replace(' ', 'T') + 'Z').getTime() : 0);
const sameName = (a, b) => (a || '').localeCompare(b || '', undefined, { sensitivity: 'base' }) === 0;
const byName = (a, b) => (a || '\uffff').localeCompare(b || '\uffff', undefined, { sensitivity: 'base' });

function addedInRange(item, range) {
  if (!range) return true;
  const t = sqlTime(item.created_at);
  if (range === 'today') {
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    return t >= midnight.getTime();
  }
  const cutoff = Date.now() - (range === 'older' ? 90 : Number(range)) * 86400000;
  return range === 'older' ? t < cutoff : t >= cutoff;
}

// ---------- Filters, sort and search ----------

// Colour families for the swatches, matched by words in a store's colour name ("Black/Summit White" → Black, White).
const COLOR_FAMILIES = [
  ['Black', '#111111', /black|onyx|\bjet\b|noir|ebony/],
  ['Grey', '#6e7180', /gr[ae]y|charcoal|heather|smoke|anthracite|silver|iron|pewter|slate|graphite|\bash\b/],
  ['White', '#ffffff', /white|ivory|\bsail\b|\bbone\b|chalk|snow/],
  ['Beige', '#d8c7a3', /beige|cream|\bsand\b|khaki|\boat|stone|ecru|natural|taupe|linen|vanilla|phantom/],
  ['Brown', '#6b5530', /brown|\btan\b|mocha|chocolate|coffee|cocoa|chestnut|wheat|camel|cognac|espresso|caramel|toffee/],
  ['Blue', '#2a4590', /blue|navy|royal|cobalt|indigo|denim|\bsky\b|teal|azure|aqua|marine|midnight/],
  ['Green', '#2f7d4c', /green|olive|sage|forest|\bmint|emerald|army|\bmoss|\bpine\b|jade|\blime\b|cargo/],
  ['Red', '#c0283b', /\bred\b|burgundy|maroon|crimson|\bwine\b|cardinal|bordeaux|scarlet|cherry|brick/],
  ['Orange', '#d9652c', /orange|\brust|burnt|coral|amber|copper|tangerine|apricot|sienna/],
  ['Yellow', '#e8c33a', /yellow|\bgold|mustard|lemon|citrus|saffron/],
  ['Pink', '#e27a91', /pink|\brose\b|blush|fuchsia|magenta|salmon|peach/],
  ['Purple', '#46307d', /purple|violet|lavender|\bplum\b|lilac|grape|mauve|orchid/],
];

// Colour text for an item: the store's colour, or the end of the title ("Beanie - Black").
const colorText = (m) => (m.color || (m.title || '').split(/\s[-–|]\s/).slice(1).pop() || '').toLowerCase();
const colorFamilies = (e) => new Set(e.members.flatMap((m) => COLOR_FAMILIES.filter(([, , re]) => re.test(colorText(m))).map(([n]) => n)));

const PRICE_BUCKETS = [
  ['u50', 0, 50],
  ['50-100', 50, 100],
  ['100-150', 100, 150],
  ['150-250', 150, 250],
  ['250+', 250, Infinity],
];

const SORTS = [
  ['new', 'Newest'],
  ['old', 'Oldest'],
  ['price-asc', 'Price: Low–High'],
  ['price-desc', 'Price: High–Low'],
  ['discount', 'Biggest discount'],
  ['drop', 'Biggest drop since added'],
  ['store', 'Store A–Z'],
  ['brand', 'Brand A–Z'],
];

const SHOW_ONLY = [
  ['stock', 'In stock', (e) => e.members.some((m) => m.available !== 0 && m.price != null)],
  ['sale', 'On sale', (e) => e.members.some((m) => salePercent(m))],
  ['low', 'Lowest price yet', (e) => e.members.some((m) => isLowest(m))],
  ['target', 'At or below my target', (e) => e.primary.target_price != null && e.price != null && e.price <= e.primary.target_price],
];

const ADDED = [
  ['', 'Any time'],
  ['today', 'Today'],
  ['7', 'Last 7 days'],
  ['30', 'Last 30 days'],
  ['90', 'Last 3 months'],
  ['older', 'Older than 3 months'],
];

const FILTER_KEY = 'wishlist-filters';
const blankFilters = () => ({ sort: 'new', q: '', stores: [], brands: [], colors: [], prices: [], show: [], added: '' });
let filters = blankFilters();
try {
  filters = { ...filters, ...JSON.parse(localStorage.getItem(FILTER_KEY) || '{}') };
} catch {
  /* start fresh */
}
const saveFilters = () => localStorage.setItem(FILTER_KEY, JSON.stringify(filters));

const matchesName = (e, key, chosen) => !chosen.length || namesOf(e, key).some((n) => chosen.some((c) => sameName(n, c)));
const bestDiscount = (e) => Math.max(0, ...e.members.map((m) => salePercent(m) || 0));

function searchText(e) {
  return e.members.flatMap((m) => [m.title, m.merchant, m.site, m.brand, m.color, m.notes, m.size]).filter(Boolean).join(' ').toLowerCase();
}

// Whether an entry passes the filters. `skip` leaves one section out, so its options can show how many items they'd give.
function passes(e, f = filters, skip = null) {
  if (!inView(e)) return false;
  if (f.q) {
    const text = searchText(e);
    if (!f.q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => text.includes(w))) return false;
  }
  if (skip !== 'stores' && !matchesName(e, 'merchant', f.stores)) return false;
  if (skip !== 'brands' && !matchesName(e, 'brand', f.brands)) return false;
  if (skip !== 'colors' && f.colors.length) {
    const fam = colorFamilies(e);
    if (!f.colors.some((c) => fam.has(c))) return false;
  }
  if (skip !== 'prices' && f.prices.length) {
    if (e.price == null) return false;
    if (!PRICE_BUCKETS.some(([key, lo, hi]) => f.prices.includes(key) && e.price >= lo && e.price < hi)) return false;
  }
  if (skip !== 'show') for (const [key, , test] of SHOW_ONLY) if (f.show.includes(key) && !test(e)) return false;
  if (skip !== 'added' && !addedInRange(e.primary, f.added)) return false;
  return true;
}

function filtered() {
  const list = entries().filter((e) => passes(e));
  const drop = (e) => (e.best.original_price && e.best.price ? (e.best.price - e.best.original_price) / e.best.original_price : 0);
  const sorters = {
    new: (a, b) => sqlTime(b.primary.created_at) - sqlTime(a.primary.created_at) || b.primary.id - a.primary.id,
    old: (a, b) => sqlTime(a.primary.created_at) - sqlTime(b.primary.created_at) || a.primary.id - b.primary.id,
    drop: (a, b) => drop(a) - drop(b),
    discount: (a, b) => bestDiscount(b) - bestDiscount(a),
    'price-asc': (a, b) => (a.price ?? Infinity) - (b.price ?? Infinity),
    'price-desc': (a, b) => (b.price ?? -1) - (a.price ?? -1),
    store: (a, b) => byName(a.best.merchant, b.best.merchant),
    brand: (a, b) => byName(a.primary.brand, b.primary.brand),
  };
  return list.sort(sorters[filters.sort] || sorters.new);
}

// Each active filter as a removable chip: [label, remove()].
function activeFilters() {
  const out = [];
  const cur = listCurrency();
  const drop = (key, value) => () => (filters[key] = filters[key].filter((v) => v !== value));
  for (const v of filters.stores) out.push([v, drop('stores', v)]);
  for (const v of filters.brands) out.push([v, drop('brands', v)]);
  for (const v of filters.colors) out.push([v, drop('colors', v)]);
  for (const v of filters.prices) out.push([priceLabel(v, cur), drop('prices', v)]);
  for (const v of filters.show) out.push([SHOW_ONLY.find(([k]) => k === v)?.[1] || v, drop('show', v)]);
  if (filters.added) out.push([`Added: ${ADDED.find(([k]) => k === filters.added)?.[1]}`, () => (filters.added = '')]);
  return out;
}

const listCurrency = () => entries().find((e) => inView(e) && e.price != null)?.currency || 'USD';
function wholeMoney(n, currency) {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 0 }).format(n);
  } catch {
    return String(n);
  }
}
function priceLabel(key, currency) {
  const [, lo, hi] = PRICE_BUCKETS.find(([k]) => k === key) || [];
  if (lo == null) return key;
  if (lo === 0) return `Under ${wholeMoney(hi, currency)}`;
  if (hi === Infinity) return `${wholeMoney(lo, currency)}+`;
  return `${wholeMoney(lo, currency)}–${wholeMoney(hi, currency)}`;
}

function renderFilters() {
  const chips = activeFilters();
  const count = $('#open-filters .badge-count');
  count.textContent = chips.length;
  count.hidden = !chips.length;
  $('#open-filters').classList.toggle('active', chips.length > 0);
  const row = $('#chips');
  row.replaceChildren(
    ...chips.map(([label, remove]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'chip';
      b.textContent = label;
      b.setAttribute('aria-label', `Remove filter: ${label}`);
      b.onclick = () => {
        remove();
        saveFilters();
        render();
      };
      return b;
    })
  );
  if (chips.length > 1) {
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'ghost chip-clear';
    clear.textContent = 'Clear all';
    clear.onclick = clearFilters;
    row.append(clear);
  }
  row.hidden = !chips.length;
  $('#sort-label').textContent = filters.sort !== 'new' ? `Sorted: ${SORTS.find(([k]) => k === filters.sort)?.[1]}` : '';
  if ($('#search').value !== filters.q && document.activeElement !== $('#search')) $('#search').value = filters.q;
}

function clearFilters() {
  filters = { ...blankFilters(), sort: filters.sort };
  saveFilters();
  render();
}

// ---------- The filter sheet ----------

const expanded = new Set(); // sections showing all their options
const LIMIT = 6;

function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text != null) n.textContent = text;
  return n;
}

// A list of radio buttons or checkboxes. options: [{ value, label, count }].
function choiceList(type, name, options, isChecked, onToggle, { collapse = true } = {}) {
  const wrap = el('div', 'fs-options');
  const limit = expanded.has(name) || !collapse ? Infinity : LIMIT;
  // Keep chosen options visible even when the list is collapsed.
  const shown = options.filter((o, i) => i < limit || isChecked(o.value));
  for (const o of shown) {
    const label = el('label', 'fs-option');
    const input = document.createElement('input');
    input.type = type;
    input.name = name;
    input.value = o.value;
    input.checked = isChecked(o.value);
    input.onchange = () => onToggle(o.value, input.checked);
    const text = el('span', 'fs-label', o.label);
    label.append(input, el('span', `fs-mark ${type}`), text);
    if (o.count != null) {
      label.append(el('span', 'fs-count', String(o.count)));
      if (!o.count && !input.checked) label.classList.add('empty');
    }
    wrap.append(label);
  }
  if (collapse && options.length > LIMIT) {
    const more = el('button', 'ghost fs-more', expanded.has(name) ? '− Less' : `+ More (${options.length - LIMIT})`);
    more.type = 'button';
    more.onclick = () => {
      expanded.has(name) ? expanded.delete(name) : expanded.add(name);
      renderSheet();
    };
    wrap.append(more);
  }
  return wrap;
}

function fsSection(title, content) {
  const s = el('section', 'fs-section');
  s.append(el('h3', null, title), content);
  return s;
}

// How many items there would be with this change to the filters.
function countWith(patch) {
  const f = { ...filters, ...patch };
  return entries().filter((e) => passes(e, f)).length;
}

function nameOptions(key, field) {
  const names = new Map();
  for (const e of entries().filter((x) => passes(x, filters, key))) {
    for (const n of namesOf(e, field)) {
      const name = [...names.keys()].find((x) => sameName(x, n)) ?? n;
      names.set(name, (names.get(name) || new Set()).add(e.key));
    }
  }
  // Chosen names stay listed even when nothing else matches them.
  for (const n of filters[key]) if (![...names.keys()].some((x) => sameName(x, n))) names.set(n, new Set());
  return [...names.entries()].sort((a, b) => b[1].size - a[1].size || byName(a[0], b[0])).map(([value, set]) => ({ value, label: value, count: set.size }));
}

function toggleIn(key) {
  return (value, on) => {
    filters[key] = on ? [...new Set([...filters[key], value])] : filters[key].filter((v) => v !== value);
    applySheet();
  };
}

function renderSheet() {
  const body = $('#filters .fs-body');
  const scroll = body.scrollTop;
  const cur = listCurrency();
  const sections = [];

  sections.push(fsSection('Sort By', choiceList('radio', 'sort', SORTS.map(([value, label]) => ({ value, label })), (v) => filters.sort === v, (v) => {
    filters.sort = v;
    applySheet();
  }, { collapse: false })));

  sections.push(fsSection('Show only', choiceList('checkbox', 'show', SHOW_ONLY.map(([value, label]) => ({
    value, label, count: countWith({ show: [...new Set([...filters.show, value])] }),
  })), (v) => filters.show.includes(v), toggleIn('show'))));

  const stores = nameOptions('stores', 'merchant');
  if (stores.length) sections.push(fsSection('Store', choiceList('checkbox', 'stores', stores, (v) => filters.stores.some((x) => sameName(x, v)), toggleIn('stores'))));
  const brands = nameOptions('brands', 'brand');
  if (brands.length) sections.push(fsSection('Brand', choiceList('checkbox', 'brands', brands, (v) => filters.brands.some((x) => sameName(x, v)), toggleIn('brands'))));

  // Colour swatches for the colours on the list.
  const pool = entries().filter((e) => passes(e, filters, 'colors'));
  const famCount = new Map();
  for (const e of pool) for (const f of colorFamilies(e)) famCount.set(f, (famCount.get(f) || 0) + 1);
  const colors = COLOR_FAMILIES.filter(([name]) => famCount.has(name) || filters.colors.includes(name));
  if (colors.length) {
    const grid = el('div', 'swatches');
    for (const [name, hex] of colors) {
      const on = filters.colors.includes(name);
      const b = el('button', 'swatch');
      b.type = 'button';
      b.setAttribute('aria-pressed', on);
      b.title = `${name} (${famCount.get(name) || 0})`;
      const dot = el('span', `dot${name === 'White' ? ' light' : ''}`);
      dot.style.background = hex;
      b.append(dot, el('span', null, name));
      b.onclick = () => toggleIn('colors')(name, !on);
      grid.append(b);
    }
    sections.push(fsSection('Color', grid));
  }

  sections.push(fsSection('Price', choiceList('checkbox', 'prices', PRICE_BUCKETS.map(([value]) => ({
    value, label: priceLabel(value, cur), count: countWith({ prices: [value] }),
  })), (v) => filters.prices.includes(v), toggleIn('prices'))));

  sections.push(fsSection('Added', choiceList('radio', 'added', ADDED.map(([value, label]) => ({ value, label })), (v) => filters.added === v, (v) => {
    filters.added = v;
    applySheet();
  }, { collapse: false })));

  body.replaceChildren(...sections);
  body.scrollTop = scroll;
  const n = filtered().length;
  $('#filters .fs-apply').textContent = n === 1 ? 'Show 1 item' : `Show ${n} items`;
  $('#filters .fs-clear').disabled = !activeFilters().length;
}

function applySheet() {
  saveFilters();
  render();
  renderSheet();
}

$('#open-filters').addEventListener('click', () => {
  renderSheet();
  $('#filters').showModal();
  $('#filters .fs-body').scrollTop = 0;
});
$('#filters .fs-close').addEventListener('click', () => $('#filters').close());
$('#filters .fs-apply').addEventListener('click', () => $('#filters').close());
$('#filters .fs-clear').addEventListener('click', () => {
  clearFilters();
  renderSheet();
});
$('#filters').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.close();
});
$('#search').addEventListener('input', () => {
  filters.q = $('#search').value.trim();
  saveFilters();
  render();
});

function render() {
  const all = entries();
  for (const tab of document.querySelectorAll('.tab')) {
    const n = all.filter((e) => (tab.dataset.view === 'purchased' ? e.primary.purchased_at : !e.primary.purchased_at)).length;
    $('.count', tab).textContent = n ? `(${n})` : '';
    tab.classList.toggle('active', tab.dataset.view === view);
  }
  renderFilters();

  const list = filtered();
  const ul = $('#items');
  ul.innerHTML = '';
  const empty = $('#empty');
  empty.hidden = list.length > 0;
  const hasAny = all.some(inView);
  empty.replaceChildren(
    hasAny
      ? filters.q && !activeFilters().length
        ? `Nothing matches “${filters.q}”.`
        : 'No items match these filters.'
      : view === 'purchased'
        ? 'Nothing marked as purchased yet.'
        : 'Nothing here yet. Share a product page to this app, or paste a link above.'
  );
  if (hasAny && !list.length) {
    const reset = el('button', 'ghost', 'Clear search and filters');
    reset.onclick = () => {
      filters = { ...blankFilters(), sort: filters.sort };
      $('#search').value = '';
      saveFilters();
      render();
    };
    empty.append(document.createElement('br'), reset);
  }
  $('.list-tools').hidden = !hasAny;

  // Total in the first item's currency; prices in other currencies are converted when a rate is known.
  const totalCurrency = list.find((e) => e.price != null)?.currency;
  const total = list.reduce((sum, e) => sum + (convert(e.price, e.currency, totalCurrency) ?? 0), 0);
  $('#summary').textContent = list.length ? `${list.length} item${list.length > 1 ? 's' : ''} · ${money(total, totalCurrency)}` : '';

  for (const entry of list) ul.append(renderEntry(entry));
  if ($('#detail').open) renderDetail();
}

function renderEntry(entry) {
  const { primary, best, members, currency } = entry;
  const item = entry.grouped ? best : primary;
  const li = $('#item-tpl').content.firstElementChild.cloneNode(true);
  li.dataset.id = primary.id;
  for (const a of li.querySelectorAll('a')) a.href = item.url;
  const img = $('img', li);
  const image = primary.image || members.find((m) => m.image)?.image;
  if (image) img.src = image;
  else $('.thumb', li).classList.add('placeholder');
  img.onerror = () => $('.thumb', li).classList.add('placeholder');

  const brand = primary.brand || members.find((m) => m.brand)?.brand;
  if (entry.grouped) {
    $('.merchant', li).textContent = [`${members.length} stores`, brand].filter(Boolean).join(' · ');
  } else {
    const store = item.merchant || item.site || '';
    $('.merchant', li).textContent = item.brand && !sameName(item.brand, store) ? `${store} · ${item.brand}` : store;
  }
  $('.title', li).textContent = primary.title || members.find((m) => m.title)?.title || primary.url;
  const lastChecked = members.map((m) => m.last_checked).filter(Boolean).sort().pop();
  $('.meta', li).textContent = primary.purchased_at
    ? `Purchased ${timeAgo(primary.purchased_at)}`
    : [!entry.grouped && !item.merchant ? item.site : '', `added ${shortDate(primary.created_at)}`, `checked ${timeAgo(lastChecked)}`]
        .filter(Boolean)
        .join(' · ');
  $('.price', li).textContent = money(entry.price ?? item.price, entry.price != null ? currency : item.currency);

  const change = $('.change', li);
  const priced = members.filter((m) => entry.values.get(m.id) != null);
  if (entry.grouped && priced.length > 1) {
    // Compare the best store with the most expensive one.
    const worst = priced.reduce((a, b) => (entry.values.get(b.id) > entry.values.get(a.id) ? b : a));
    const saving = entry.values.get(worst.id) - entry.price;
    change.textContent =
      saving >= 0.01 ? `best at ${best.merchant || best.site} · ${money(saving, currency)} less than ${worst.merchant || worst.site}` : 'same price everywhere';
    change.className = saving >= 0.01 ? 'change down' : 'change';
  } else if (item.price && item.original_price && item.price !== item.original_price) {
    const pct = ((item.price - item.original_price) / item.original_price) * 100;
    change.textContent = `${pct < 0 ? '▼' : '▲'} ${Math.abs(pct).toFixed(0)}% since added (${money(item.original_price, item.currency)})`;
    change.className = `change ${pct < 0 ? 'down' : 'up'}`;
  } else if (item.price && item.lowest_price && item.lowest_price < item.price) {
    change.textContent = `low ${money(item.lowest_price, item.currency)}`;
  }
  if (!primary.purchased_at) addBadges($('.price-row', li), item);
  if (primary.size) {
    const chip = document.createElement('span');
    chip.className = 'target';
    chip.textContent = `size ${primary.size}`;
    $('.price-row', li).append(chip);
  }
  const target = primary.target_price;
  if (!primary.purchased_at && target && members.some((m) => m.available !== 0 && entry.values.get(m.id) != null && entry.values.get(m.id) <= target)) {
    li.classList.add('hit');
  }
  if (target) {
    const t = document.createElement('span');
    t.className = 'target';
    t.textContent = `target ${money(target, currency)}`;
    $('.price-row', li).append(t);
  }
  if (members.every((m) => m.available === 0)) li.classList.add('oos');
  if (primary.purchased_at) li.classList.add('purchased');

  sparkline($('.spark', li), item.history || []);
  const status = $('.status', li);
  if (!primary.purchased_at && !entry.grouped) {
    const note = storeNote(item);
    if (item.status === 'pending') status.textContent = 'Checking price…';
    else if (note.startsWith('size')) status.textContent = note.charAt(0).toUpperCase() + note.slice(1);
    else if (item.available === 0) status.textContent = 'Out of stock';
    else if (item.error) status.textContent = item.error;
  }
  if (entry.grouped) $('.info', li).insertBefore(renderStores(entry), $('.status', li));
  $('.notes', li).textContent = primary.notes || '';
  $('.more', li).onclick = () => openMenu(entry);
  // Tapping the item opens its details; store names and buttons keep their own actions.
  li.addEventListener('click', (e) => {
    if (e.target.closest('button, .store-name')) return;
    e.preventDefault();
    openDetail(entry.key);
  });
  return li;
}

// The list of stores under a product, cheapest first.
function renderStores(entry, { keys = false } = {}) {
  const ul = document.createElement('ul');
  ul.className = 'stores';
  const rank = (m) => (entry.values.get(m.id) == null ? Infinity : entry.values.get(m.id) + (m.available === 0 ? 1e9 : 0));
  for (const m of [...entry.members].sort((a, b) => rank(a) - rank(b) || a.id - b.id)) {
    const row = $('#store-tpl').content.firstElementChild.cloneNode(true);
    if (m.id === entry.best.id && entry.price != null) row.classList.add('best');
    const a = $('.store-name', row);
    a.href = m.url;
    a.textContent = m.merchant || m.site;
    $('.store-note', row).textContent = storeNote(m);
    if (keys) {
      // Matches the store's line in the price chart.
      const key = document.createElement('span');
      key.className = 'key';
      key.style.background = seriesColor(entry.members.indexOf(m));
      row.prepend(key);
    }
    let price = m.price != null ? money(m.price, m.currency) : '';
    const converted = entry.values.get(m.id);
    if (m.price != null && m.currency && m.currency !== entry.currency && converted != null) price += ` (≈ ${money(converted, entry.currency)})`;
    $('.store-price', row).textContent = price;
    if (m.available === 0) row.classList.add('oos');
    $('.store-more', row).onclick = () => openMenu(entry, m);
    ul.append(row);
  }
  return ul;
}

// ---------- Detail screen ----------

let detailKey = null;
const seriesColor = (i) => (i >= 0 && i < 8 ? `var(--series-${i + 1})` : 'var(--muted)');

function openDetail(key) {
  detailKey = key;
  renderDetail();
  if (!$('#detail').open) $('#detail').showModal();
  $('#detail').scrollTop = 0;
}

function renderDetail() {
  const dialog = $('#detail');
  const entry = entries().find((e) => e.key === detailKey);
  if (!entry) {
    if (dialog.open) dialog.close();
    return;
  }
  const { primary, best, members, currency } = entry;
  const item = entry.grouped ? best : primary;
  const el = $('#detail-tpl').content.firstElementChild.cloneNode(true);

  const img = $('.detail-img', el);
  const image = primary.image || members.find((m) => m.image)?.image;
  if (image) img.src = image;
  else img.remove();
  img.onerror = () => img.remove();

  const brand = primary.brand || members.find((m) => m.brand)?.brand;
  $('.merchant', el).textContent = entry.grouped
    ? [`${members.length} stores`, brand].filter(Boolean).join(' · ')
    : [item.merchant || item.site, brand && !sameName(brand, item.merchant) ? brand : ''].filter(Boolean).join(' · ');
  $('.detail-title', el).textContent = primary.title || members.find((m) => m.title)?.title || primary.url;
  const color = primary.color || members.find((m) => m.color)?.color;
  $('.detail-color', el).textContent = color ? `Colour: ${color}` : '';
  $('.price', el).textContent = money(entry.price ?? item.price, entry.price != null ? currency : item.currency);
  const where = $('.change', el);
  if (entry.grouped && entry.price != null) where.textContent = `best at ${best.merchant || best.site}`;
  if (!primary.purchased_at) addBadges($('.price-row', el), item);
  if (primary.target_price) {
    const t = document.createElement('span');
    t.className = 'target';
    t.textContent = `target ${money(primary.target_price, currency)}`;
    $('.price-row', el).append(t);
  }

  // Size picker: prices and stock then follow that size at every store.
  const sizes = sizeChoices(entry);
  if (sizes.length || primary.size) {
    $('.size-row', el).hidden = false;
    const select = $('.size', el);
    const label = (s) => {
      const where = members.length > 1 ? ` (${s.inStock} of ${s.stores} store${s.stores > 1 ? 's' : ''})` : '';
      return `${s.name}${s.inStock ? (members.length > 1 ? `: in stock${where}` : '') : ': sold out'}`;
    };
    select.replaceChildren(new Option('Any size (cheapest in stock)', ''), ...sizes.map((s) => new Option(label(s), s.name)));
    if (primary.size && !sizes.some((s) => s.key === sizeKey(primary.size))) select.append(new Option(`${primary.size}: not listed`, primary.size));
    select.value = sizes.find((s) => s.key === sizeKey(primary.size))?.name ?? primary.size ?? '';
    select.onchange = () => setSize(entry, select.value);
    $('.size-hint', el).textContent = primary.size
      ? `Prices, stock and alerts follow size ${primary.size}${members.length > 1 ? ' at every store' : ''}.`
      : 'Pick your size to see its price and stock, and get an alert when it comes back in stock.';
  }

  drawChart($('.chart', el), $('.legend', el), entry);
  $('.stats', el).textContent = priceStats(entry);
  fillChanges($('.changes tbody', el), entry);
  if (!members.some((m) => m.history?.length)) $('.changes', el).hidden = true;

  $('.stores-wrap', el).append(renderStores(entry, { keys: members.length > 1 }));
  $('.notes', el).textContent = primary.notes || '';
  const open = $('.open', el);
  open.href = item.url;
  open.textContent = `↗ Open at ${item.merchant || item.site}`;
  $('.refresh', el).hidden = Boolean(primary.purchased_at);
  $('.refresh', el).onclick = () => refreshItems(entry, members);
  $('.edit', el).onclick = () => openEdit(primary);
  $('.more', el).onclick = () => openMenu(entry);
  $('.close', el).onclick = () => dialog.close();
  dialog.replaceChildren(el);
}

$('#detail').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.close();
});
$('#detail').addEventListener('close', () => (detailKey = null));

async function setSize(entry, size) {
  try {
    await api(`/api/items/${entry.primary.id}`, { method: 'PATCH', body: { size } });
    await load();
    const fresh = entries().find((e) => e.key === entry.key);
    toast(size ? `Following size ${size}${fresh?.price != null ? `: ${money(fresh.price, fresh.currency)}` : ''}` : 'Showing the cheapest size in stock');
  } catch (err) {
    toast(err.message, { error: true });
  }
}

// Price points for one store in the product's currency, oldest first.
function seriesFor(entry) {
  return entry.members
    .map((m, i) => ({
      m,
      color: seriesColor(i),
      name: m.merchant || m.site,
      pts: (m.history || [])
        .map((h) => ({ t: sqlTime(h.checked_at), v: convert(h.price, h.currency || m.currency || entry.currency, entry.currency) }))
        .filter((p) => p.v != null),
    }))
    .filter((s) => s.pts.length);
}

function priceStats(entry) {
  const pts = seriesFor(entry).flatMap((s) => s.pts.map((p) => ({ ...p, store: s.name })));
  if (!pts.length) return '';
  const low = pts.reduce((a, b) => (b.v < a.v ? b : a));
  const high = pts.reduce((a, b) => (b.v > a.v ? b : a));
  const multi = entry.members.length > 1;
  const parts = [`Lowest ${money(low.v, entry.currency)}${multi ? ` at ${low.store}` : ''} on ${shortDate(low.t)}`];
  if (high.v > low.v) parts.push(`highest ${money(high.v, entry.currency)}`);
  const first = entry.primary.original_price;
  if (first != null && !multi) parts.push(`${money(first, entry.primary.currency)} when added`);
  return parts.join(' · ');
}

function fillChanges(tbody, entry) {
  const rows = entry.members
    .flatMap((m) => (m.history || []).map((h) => ({ h, m })))
    .sort((a, b) => sqlTime(b.h.checked_at) - sqlTime(a.h.checked_at));
  for (const { h, m } of rows) {
    const tr = document.createElement('tr');
    for (const text of [shortDate(h.checked_at), m.merchant || m.site, money(h.price, h.currency || m.currency)]) {
      const td = document.createElement('td');
      td.textContent = text;
      tr.append(td);
    }
    tbody.append(tr);
  }
}

// Step-line price chart, one line per store, with a crosshair that reads out every store at that date.
function drawChart(box, legend, entry) {
  const series = seriesFor(entry);
  const svg = $('svg', box);
  const tip = $('.tip', box);
  if (!series.length) {
    box.replaceChildren(Object.assign(document.createElement('p'), { className: 'hint', textContent: 'No price history yet.' }));
    return;
  }
  const ns = 'http://www.w3.org/2000/svg';
  const make = (tag, attrs) => {
    const n = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    return n;
  };
  requestAnimationFrame(() => {
    const W = Math.max(box.clientWidth, 260);
    const H = 170;
    const pad = { l: 58, r: 14, t: 10, b: 24 };
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('width', W);
    svg.setAttribute('height', H);
    svg.replaceChildren();

    const now = Date.now();
    let t0 = Math.min(...series.flatMap((s) => s.pts.map((p) => p.t)));
    if (now - t0 < 86400000) t0 = now - 86400000;
    const values = series.flatMap((s) => s.pts.map((p) => p.v));
    const target = entry.primary.target_price;
    if (target) values.push(target);
    let lo = Math.min(...values), hi = Math.max(...values);
    if (hi - lo < hi * 0.02) {
      lo -= hi * 0.05;
      hi += hi * 0.05;
    }
    const span = hi - lo;
    lo -= span * 0.08;
    hi += span * 0.08;
    const x = (t) => pad.l + ((t - t0) / (now - t0)) * (W - pad.l - pad.r);
    const y = (v) => pad.t + (1 - (v - lo) / (hi - lo)) * (H - pad.t - pad.b);
    const whole = hi - lo > 30;
    const label = (v) => {
      try {
        return new Intl.NumberFormat(undefined, { style: 'currency', currency: entry.currency, maximumFractionDigits: whole ? 0 : 2 }).format(v);
      } catch {
        return v.toFixed(whole ? 0 : 2);
      }
    };

    // Recessive grid with three price labels.
    for (const v of [lo + (hi - lo) * 0.1, (lo + hi) / 2, hi - (hi - lo) * 0.1]) {
      svg.append(make('line', { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: 'grid' }));
      const t = make('text', { x: pad.l - 6, y: y(v) + 4, 'text-anchor': 'end', class: 'axis' });
      t.textContent = label(v);
      svg.append(t);
    }
    for (const [t, anchor, text] of [[t0, 'start', shortDate(t0)], [now, 'end', 'today']]) {
      const n = make('text', { x: x(t), y: H - 6, 'text-anchor': anchor, class: 'axis' });
      n.textContent = text;
      svg.append(n);
    }
    if (target) {
      svg.append(make('line', { x1: pad.l, x2: W - pad.r, y1: y(target), y2: y(target), class: 'target-line' }));
      const n = make('text', { x: W - pad.r, y: y(target) - 4, 'text-anchor': 'end', class: 'axis' });
      n.textContent = 'target';
      svg.append(n);
    }

    // One step line per store, extended to today, with a dot on the current price.
    for (const s of series) {
      let d = `M${x(s.pts[0].t)},${y(s.pts[0].v)}`;
      for (const p of s.pts.slice(1)) d += `H${x(p.t)}V${y(p.v)}`;
      d += `H${x(now)}`;
      svg.append(make('path', { d, class: 'series', stroke: s.color }));
      const last = s.pts[s.pts.length - 1];
      svg.append(make('circle', { cx: x(now), cy: y(last.v), r: 4, fill: s.color, class: 'end-dot' }));
    }

    // Crosshair and tooltip.
    const cross = make('line', { y1: pad.t, y2: H - pad.b, class: 'crosshair', visibility: 'hidden' });
    const hit = make('rect', { x: pad.l, y: 0, width: W - pad.l - pad.r, height: H, fill: 'transparent' });
    svg.append(cross, hit);
    const show = (clientX) => {
      const rect = svg.getBoundingClientRect();
      const px = Math.min(Math.max(clientX - rect.left, pad.l), W - pad.r);
      const t = t0 + ((px - pad.l) / (W - pad.l - pad.r)) * (now - t0);
      cross.setAttribute('x1', px);
      cross.setAttribute('x2', px);
      cross.setAttribute('visibility', 'visible');
      const date = document.createElement('div');
      date.className = 'tip-date';
      date.textContent = new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
      const rows = series
        .map((s) => ({ s, p: [...s.pts].reverse().find((p) => p.t <= t) }))
        .filter((r) => r.p)
        .sort((a, b) => a.p.v - b.p.v)
        .map(({ s, p }) => {
          const row = document.createElement('div');
          row.className = 'tip-row';
          const key = document.createElement('span');
          key.className = 'tip-key';
          key.style.background = s.color;
          const value = document.createElement('strong');
          value.textContent = money(p.v, entry.currency);
          const name = document.createElement('span');
          name.textContent = series.length > 1 ? s.name : '';
          row.append(key, value, name);
          return row;
        });
      tip.replaceChildren(date, ...(rows.length ? rows : [Object.assign(document.createElement('div'), { textContent: 'Not tracked yet' })]));
      tip.hidden = false;
      const left = px + 12 + tip.offsetWidth > W ? px - 12 - tip.offsetWidth : px + 12;
      tip.style.left = `${Math.max(0, left)}px`;
    };
    hit.addEventListener('pointermove', (e) => show(e.clientX));
    hit.addEventListener('pointerdown', (e) => show(e.clientX));
    hit.addEventListener('pointerleave', () => {
      cross.setAttribute('visibility', 'hidden');
      tip.hidden = true;
    });
  });

  // Legend for two or more stores (the store list below also carries the colour keys).
  legend.replaceChildren(
    ...(series.length > 1
      ? series.map((s) => {
          const item = document.createElement('span');
          const key = document.createElement('span');
          key.className = 'tip-key';
          key.style.background = s.color;
          item.append(key, document.createTextNode(s.name));
          return item;
        })
      : [])
  );
}

async function load() {
  items = await api('/api/items');
  render();
}

async function loadRates() {
  try {
    rates = await api('/api/rates');
    render();
  } catch {
    /* compare same-currency prices only */
  }
}

const replaceItem = (updated) => (items = items.map((i) => (i.id === updated.id ? updated : i)));
const nameOf = (item) => (item.title ? `“${item.title.slice(0, 50)}”` : 'Item');

async function refreshItems(entry, list) {
  const li = document.querySelector(`.item[data-id="${entry.primary.id}"]`);
  li?.classList.add('busy');
  if (list.length > 1) toast(`Checking ${list.length} stores…`, { ms: 30000 });
  try {
    const results = await Promise.all(list.map((m) => api(`/api/items/${m.id}/refresh`, { method: 'POST' })));
    results.forEach(replaceItem);
    render();
    if (list.length > 1) {
      const fresh = makeEntry(items.filter((i) => list.some((m) => m.id === i.id)));
      toast(fresh.price != null ? `Best price: ${money(fresh.price, fresh.currency)} at ${fresh.best.merchant || fresh.best.site}` : 'Updated');
    } else {
      const updated = results[0];
      toast(updated.price ? `Price: ${money(updated.price, updated.currency)}` : updated.error || 'Updated');
    }
  } catch (err) {
    toast(err.message, { error: true });
  } finally {
    document.querySelector(`.item[data-id="${entry.primary.id}"]`)?.classList.remove('busy');
    li?.classList.remove('busy');
  }
}

async function setPurchased(item, purchased) {
  try {
    await api(`/api/items/${item.id}`, { method: 'PATCH', body: { purchased } });
    await load(); // the server marks every store's link for this product
    toast(purchased ? `${nameOf(item)} moved to Purchased` : `${nameOf(item)} is back on your wishlist`, {
      undo: () => setPurchased(item, !purchased),
    });
  } catch (err) {
    toast(err.message, { error: true });
  }
}

// Removal hides the items at once and only deletes them on the server once the Undo window has passed.
function removeItems(list, label) {
  const ids = list.map((i) => i.id);
  const commit = () => {
    for (const id of ids) pendingDeletes.delete(id);
    items = items.filter((i) => !ids.includes(i.id));
    Promise.all(ids.map((id) => api(`/api/items/${id}`, { method: 'DELETE' }))).catch((err) => {
      toast(`Couldn't remove: ${err.message}`, { error: true });
      load();
    });
  };
  const timer = setTimeout(commit, 6000);
  for (const id of ids) pendingDeletes.set(id, timer);
  render();
  toast(`${label} removed`, {
    ms: 6000,
    undo: () => {
      clearTimeout(timer);
      for (const id of ids) pendingDeletes.delete(id);
      render();
    },
  });
}

// If the app is closed during the Undo window, finish the removals now.
function flushDeletes() {
  for (const [id, timer] of [...pendingDeletes]) {
    clearTimeout(timer);
    pendingDeletes.delete(id);
    items = items.filter((i) => i.id !== id);
    fetch(`/api/items/${id}`, { method: 'DELETE', credentials: 'same-origin', keepalive: true });
  }
}
addEventListener('pagehide', flushDeletes);

async function shareItem(item) {
  const data = { title: item.title || undefined, url: item.url };
  if (navigator.share) {
    try {
      await navigator.share(data);
      return;
    } catch (err) {
      if (err.name === 'AbortError') return;
    }
  }
  try {
    await navigator.clipboard.writeText(item.url);
    toast('Link copied');
  } catch {
    prompt('Copy this link:', item.url);
  }
}

// A Google Shopping search for the product: by style code when there is one, otherwise by brand and name.
function findUrl(entry) {
  const codes = entry.members.flatMap((m) => (m.codes || '').split(' '));
  const style = codes.find((c) => c.startsWith('style:'))?.slice(6);
  const p = entry.primary;
  const title = (p.title || entry.members.find((m) => m.title)?.title || '').replace(/\s+[|–—]\s.*$/, '').trim();
  const brand = p.brand && !title.toLowerCase().startsWith(p.brand.toLowerCase()) ? `${p.brand} ` : '';
  const q = style ? `${brand}${style}` : `${brand}${title}`;
  return `https://www.google.com/search?tbm=shop&q=${encodeURIComponent(q.trim() || p.url)}`;
}

// The ⋯ menu: for a whole product, or (from a store row) for one store's link.
function openMenu(entry, single = null) {
  const item = single || (entry.grouped ? entry.best : entry.primary);
  menuTarget = { entry, item, single: Boolean(single) };
  const menu = $('#menu');
  $('.sheet-title', menu).textContent = single
    ? [item.merchant || item.site, item.title].filter(Boolean).join(' · ')
    : [entry.grouped ? `${entry.members.length} stores` : item.merchant, entry.primary.title].filter(Boolean).join(' · ') || item.url;
  const purchased = Boolean(entry.primary.purchased_at);
  $('[value=purchased]', menu).hidden = purchased || Boolean(single);
  $('[value=unpurchased]', menu).hidden = !purchased || Boolean(single);
  $('[value=refresh]', menu).hidden = purchased;
  $('[value=refresh]', menu).textContent = !single && entry.grouped ? '↻ Check all prices now' : '↻ Check price now';
  $('[value=open]', menu).textContent = !single && entry.grouped ? `↗ Open at ${item.merchant || item.site} (best price)` : '↗ Open in store';
  $('[value=add-store]', menu).hidden = Boolean(single);
  const find = $('.find', menu);
  find.hidden = Boolean(single);
  find.href = findUrl(entry);
  $('[value=ungroup]', menu).hidden = !single;
  $('[value=delete]', menu).textContent = single
    ? '🗑 Remove this store'
    : entry.grouped
      ? `🗑 Remove from list (all ${entry.members.length} stores)`
      : '🗑 Remove from list';
  menu.returnValue = '';
  menu.showModal();
}

$('#menu .find').addEventListener('click', () => $('#menu').close('cancel'));

$('#menu').addEventListener('close', () => {
  const target = menuTarget;
  menuTarget = null;
  if (!target) return;
  const { entry, item, single } = target;
  const label = single ? `${item.merchant || item.site} link` : nameOf(entry.primary);
  const actions = {
    open: () => window.open(item.url, '_blank', 'noopener'),
    refresh: () => refreshItems(entry, single ? [item] : entry.members),
    edit: () => openEdit(single ? item : entry.primary),
    share: () => shareItem(item),
    'add-store': () => openAddStore(entry),
    ungroup: () => ungroup(item),
    purchased: () => setPurchased(entry.primary, true),
    unpurchased: () => setPurchased(entry.primary, false),
    delete: () => removeItems(single ? [item] : entry.members, label),
  };
  actions[$('#menu').returnValue]?.();
});
// Tapping outside the sheet closes it.
$('#menu').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.close('cancel');
});

async function ungroup(item, { quiet = false } = {}) {
  try {
    await api(`/api/items/${item.id}`, { method: 'PATCH', body: { ungroup: true } });
    await load();
    if (!quiet) toast(`${item.merchant || item.site} is now a separate item`);
  } catch (err) {
    toast(err.message, { error: true });
  }
}

let addStoreEntry = null;
function openAddStore(entry) {
  addStoreEntry = entry;
  const f = $('#add-store-form').elements;
  f.url.value = '';
  $('#add-store .find').href = findUrl(entry);
  // Other products on the list that could be the same thing.
  const others = entries().filter((e) => e.key !== entry.key && !e.primary.purchased_at);
  f.existing.replaceChildren(
    new Option(others.length ? 'Choose an item…' : 'No other items', ''),
    ...others.map((e) => new Option([e.grouped ? `${e.members.length} stores` : e.primary.merchant, e.primary.title || e.primary.url].filter(Boolean).join(' · ').slice(0, 90), e.key))
  );
  f.existing.disabled = !others.length;
  $('#add-store').returnValue = '';
  $('#add-store').showModal();
}

$('#add-store .find').addEventListener('click', () => $('#add-store').close('cancel'));

$('#add-store').addEventListener('close', async () => {
  const entry = addStoreEntry;
  addStoreEntry = null;
  const f = $('#add-store-form').elements;
  if (!entry || $('#add-store').returnValue !== 'add') return;
  const url = f.url.value.trim();
  const other = entries().find((e) => e.key === f.existing.value);
  if (!url && !other) return toast('Paste a link, or choose an item on your list', { error: true });
  const groupWith = entry.primary.id;
  try {
    if (other) {
      // Combine: every store of the chosen item joins this product.
      toast('Combining…', { ms: 30000 });
      const results = [];
      for (const m of other.members) results.push(await api('/api/items', { method: 'POST', body: { url: m.url, group_with: groupWith } }));
      await load();
      const differ = results.some((r) => r.codes_differ);
      toast(differ ? 'Combined, but the product codes differ: check they are the same item' : 'Combined into one item', {
        error: differ,
        ms: 8000,
        undo: async () => {
          for (const m of other.members) await ungroup(m, { quiet: true });
        },
      });
    }
    if (url) {
      toast('Adding store… fetching price', { ms: 30000 });
      const added = await api('/api/items', { method: 'POST', body: { url, group_with: groupWith } });
      await load();
      const store = added.merchant || added.site || 'Store';
      const price = added.price ? ` at ${money(added.price, added.currency)}` : '';
      // Undo takes a link that was already on the list back out of the group, and deletes a new one.
      const undo = added.moved
        ? () => ungroup(added)
        : async () => {
            await api(`/api/items/${added.id}`, { method: 'DELETE' }).catch(() => {});
            await load();
          };
      if (added.duplicate) toast(`${store} is already one of this item's stores`);
      else if (added.codes_differ) toast(`${store} added${price}, but its product code is different: check it's the same item`, { error: true, ms: 10000, undo });
      else toast(`${store} added${price}`, { undo });
    }
  } catch (err) {
    toast(err.message, { error: true });
  }
});

async function addItem(payload) {
  toast('Adding… fetching price', { ms: 30000 });
  const item = await api('/api/items', { method: 'POST', body: payload });
  view = item.purchased_at ? 'purchased' : 'wishlist';
  await load();
  const from = item.merchant ? ` from ${item.merchant}` : '';
  const auto = item.auto_grouped;
  if (item.duplicate) toast(`${nameOf(item)} is already on your list (price refreshed)`);
  else if (auto) {
    toast(`${item.merchant || 'This store'} added to ${nameOf(auto)}${auto.merchant ? ` (${auto.merchant})` : ''}: same product code ${auto.code}`, {
      ms: 10000,
      undo: () => ungroup(item),
    });
  } else toast(`${nameOf(item)}${from} added${item.price ? ` at ${money(item.price, item.currency)}` : ''}`);
}

function openEdit(item) {
  editing = item;
  const f = $('#edit-form').elements;
  f.title.value = item.title || '';
  f.merchant.value = item.merchant || '';
  f.brand.value = item.brand || '';
  f.color.value = item.color || '';
  f.target_price.value = item.target_price ?? '';
  f.price.value = '';
  f.price.placeholder = item.price != null ? String(item.price) : '';
  f.notes.value = item.notes || '';
  $('#edit').returnValue = '';
  $('#edit').showModal();
}

$('#edit').addEventListener('close', async () => {
  const action = $('#edit').returnValue;
  const f = $('#edit-form').elements;
  const item = editing;
  editing = null;
  if (!item) return;
  if (action === 'delete') return removeItems([item], nameOf(item));
  if (action !== 'save') return;
  try {
    const body = { title: f.title.value, notes: f.notes.value, target_price: f.target_price.value };
    if (f.merchant.value.trim() !== (item.merchant || '')) body.merchant = f.merchant.value;
    if (f.brand.value.trim() !== (item.brand || '')) body.brand = f.brand.value;
    if (f.color.value.trim() !== (item.color || '')) body.color = f.color.value;
    if (f.price.value) body.price = f.price.value;
    await api(`/api/items/${item.id}`, { method: 'PATCH', body });
    await load(); // notes and target price apply to every store's link
  } catch (err) {
    toast(err.message, { error: true });
  }
});

function showLogin() {
  $('#login').hidden = false;
  $('#app').hidden = true;
  $('#refresh-all').hidden = true;
}

function showApp() {
  $('#login').hidden = true;
  $('#app').hidden = false;
  $('#refresh-all').hidden = false;
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    await api('/api/login', { method: 'POST', body: { token: e.target.token.value } });
    $('#login-error').textContent = '';
    await start();
  } catch (err) {
    $('#login-error').textContent = err.message;
  }
});

$('#add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = e.target.url;
  try {
    await addItem({ url: input.value });
    input.value = '';
  } catch (err) {
    toast(err.message, { error: true });
  }
});

$('#refresh-all').addEventListener('click', async () => {
  try {
    const { queued } = await api('/api/refresh-all', { method: 'POST' });
    toast(`Checking ${queued} price${queued === 1 ? '' : 's'} in the background…`);
    setTimeout(load, 15000);
  } catch (err) {
    toast(err.message, { error: true });
  }
});

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => {
    view = tab.dataset.view;
    render();
  });
}

// Handles links arriving from the Android share sheet (Web Share Target → /share?url=&title=&text=).
async function handleShare() {
  if (location.pathname !== '/share') return;
  const params = new URLSearchParams(location.search);
  history.replaceState(null, '', '/');
  const payload = { url: params.get('url') || '', title: params.get('title') || '', text: params.get('text') || '' };
  if (!payload.url && !payload.text) return;
  try {
    await addItem(payload);
  } catch (err) {
    toast(err.message, { error: true });
  }
}

// Reloads the app when the server has a newer build than the one running here.
let runningBuild = null;
function reloadForUpdate(build) {
  // At most once per build, so a stale cache can never cause a reload loop.
  if (sessionStorage.getItem('reloadedFor') === build) return;
  sessionStorage.setItem('reloadedFor', build);
  location.reload();
}

async function checkForUpdate() {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    reg?.update().catch(() => {});
    const session = await api('/api/session');
    if (runningBuild && session.build && session.build !== runningBuild) reloadForUpdate(session.build);
  } catch {
    /* offline or signed out: try again next time */
  }
}

async function start() {
  try {
    const session = await api('/api/session');
    $('#version').textContent = session.version ? `Wishlist v${session.version}` : '';
    runningBuild ??= session.build;
  } catch {
    return; // showLogin() already called; the share (if any) is handled after sign-in.
  }
  showApp();
  await load();
  loadRates();
  await handleShare();
}

if ('serviceWorker' in navigator) {
  const hadController = Boolean(navigator.serviceWorker.controller);
  navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {});
  // A new service worker took over: load the new version (not on the very first install).
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    reloading = true;
    location.reload();
  });
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || $('#app').hidden) return;
  checkForUpdate();
  load().catch(() => {});
});
start();
