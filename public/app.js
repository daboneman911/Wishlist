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

function shortDate(sqlDate) {
  if (!sqlDate) return '';
  const d = new Date(sqlDate.replace(' ', 'T') + 'Z');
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

function filtered() {
  const merchant = $('#merchant-filter').value;
  const brand = $('#brand-filter').value;
  const range = $('#date-filter').value;
  const list = entries().filter(
    (e) =>
      inView(e) &&
      (!merchant || namesOf(e, 'merchant').some((n) => sameName(n, merchant))) &&
      (!brand || namesOf(e, 'brand').some((n) => sameName(n, brand))) &&
      addedInRange(e.primary, range)
  );
  const drop = (e) => (e.best.original_price && e.best.price ? (e.best.price - e.best.original_price) / e.best.original_price : 0);
  const sorters = {
    new: (a, b) => sqlTime(b.primary.created_at) - sqlTime(a.primary.created_at) || b.primary.id - a.primary.id,
    old: (a, b) => sqlTime(a.primary.created_at) - sqlTime(b.primary.created_at) || a.primary.id - b.primary.id,
    drop: (a, b) => drop(a) - drop(b),
    'price-asc': (a, b) => (a.price ?? Infinity) - (b.price ?? Infinity),
    'price-desc': (a, b) => (b.price ?? -1) - (a.price ?? -1),
    store: (a, b) => byName(a.best.merchant, b.best.merchant),
    brand: (a, b) => byName(a.primary.brand, b.primary.brand),
  };
  return list.sort(sorters[$('#sort').value] || sorters.new);
}

// Fills a filter dropdown with the names in the current tab, with counts. Names differing only in case are merged.
function renderNameFilter(select, allLabel, key) {
  const current = select.value;
  const counts = new Map();
  for (const e of entries().filter(inView)) {
    const seen = new Set();
    for (const value of namesOf(e, key)) {
      const name = [...counts.keys()].find((n) => sameName(n, value)) ?? value;
      if (seen.has(name)) continue;
      seen.add(name);
      counts.set(name, (counts.get(name) || 0) + 1);
    }
  }
  const names = [...counts.keys()].sort(byName);
  select.replaceChildren(new Option(allLabel, ''), ...names.map((n) => new Option(`${n} (${counts.get(n)})`, n)));
  select.value = counts.has(current) ? current : '';
}

function renderFilters() {
  renderNameFilter($('#merchant-filter'), 'All stores', 'merchant');
  renderNameFilter($('#brand-filter'), 'All brands', 'brand');
  const anyActive = ['#merchant-filter', '#brand-filter', '#date-filter'].map((sel) => {
    const el = $(sel);
    el.classList.toggle('active', Boolean(el.value));
    return Boolean(el.value);
  });
  $('#clear-filters').hidden = !anyActive.some(Boolean);
  $('.filters').hidden = !entries().some(inView);
}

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
  empty.textContent = hasAny
    ? 'No items match these filters.'
    : view === 'purchased'
      ? 'Nothing marked as purchased yet.'
      : 'Nothing here yet. Share a product page to this app, or paste a link above.';

  // Total in the first item's currency; prices in other currencies are converted when a rate is known.
  const totalCurrency = list.find((e) => e.price != null)?.currency;
  const total = list.reduce((sum, e) => sum + (convert(e.price, e.currency, totalCurrency) ?? 0), 0);
  $('#summary').textContent = list.length ? `${list.length} item${list.length > 1 ? 's' : ''} · ${money(total, totalCurrency)}` : '';

  for (const entry of list) ul.append(renderEntry(entry));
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
    if (item.status === 'pending') status.textContent = 'Checking price…';
    else if (item.available === 0) status.textContent = 'Out of stock';
    else if (item.error) status.textContent = item.error;
  }
  if (entry.grouped) $('.info', li).insertBefore(renderStores(entry), $('.status', li));
  $('.notes', li).textContent = primary.notes || '';
  $('.more', li).onclick = () => openMenu(entry);
  return li;
}

// The list of stores under a product, cheapest first.
function renderStores(entry) {
  const ul = document.createElement('ul');
  ul.className = 'stores';
  const rank = (m) => (entry.values.get(m.id) == null ? Infinity : entry.values.get(m.id) + (m.available === 0 ? 1e9 : 0));
  for (const m of [...entry.members].sort((a, b) => rank(a) - rank(b) || a.id - b.id)) {
    const row = $('#store-tpl').content.firstElementChild.cloneNode(true);
    if (m.id === entry.best.id && entry.price != null) row.classList.add('best');
    const a = $('.store-name', row);
    a.href = m.url;
    a.textContent = m.merchant || m.site;
    let note = '';
    if (m.status === 'pending') note = 'checking…';
    else if (m.available === 0) note = 'out of stock';
    else if (m.price == null) note = m.status === 'blocked' ? 'blocked' : 'no price';
    $('.store-note', row).textContent = note;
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
$('#sort').addEventListener('change', render);
for (const sel of ['#merchant-filter', '#brand-filter', '#date-filter']) $(sel).addEventListener('change', render);
$('#clear-filters').addEventListener('click', () => {
  for (const sel of ['#merchant-filter', '#brand-filter', '#date-filter']) $(sel).value = '';
  render();
});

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
