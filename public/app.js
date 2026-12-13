const $ = (sel, el = document) => el.querySelector(sel);
let items = [];
let view = 'wishlist'; // or 'purchased'
let editing = null;
let menuItem = null;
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
const inView = (i) => (view === 'purchased' ? Boolean(i.purchased_at) : !i.purchased_at);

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
  const list = visibleItems().filter(
    (i) => inView(i) && (!merchant || i.merchant === merchant) && (!brand || sameName(i.brand, brand)) && addedInRange(i, range)
  );
  const drop = (i) => (i.original_price && i.price ? (i.price - i.original_price) / i.original_price : 0);
  const sorters = {
    new: (a, b) => sqlTime(b.created_at) - sqlTime(a.created_at) || b.id - a.id,
    old: (a, b) => sqlTime(a.created_at) - sqlTime(b.created_at) || a.id - b.id,
    drop: (a, b) => drop(a) - drop(b),
    'price-asc': (a, b) => (a.price ?? Infinity) - (b.price ?? Infinity),
    'price-desc': (a, b) => (b.price ?? -1) - (a.price ?? -1),
    store: (a, b) => byName(a.merchant, b.merchant),
    brand: (a, b) => byName(a.brand, b.brand),
  };
  return list.sort(sorters[$('#sort').value] || sorters.new);
}

// Fills a filter dropdown with the names in the current tab, with counts. Names differing only in case are merged.
function renderNameFilter(select, allLabel, key) {
  const current = select.value;
  const counts = new Map();
  for (const i of visibleItems().filter(inView)) {
    if (!i[key]) continue;
    const name = [...counts.keys()].find((n) => sameName(n, i[key])) ?? i[key];
    counts.set(name, (counts.get(name) || 0) + 1);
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
  $('.filters').hidden = !visibleItems().some(inView);
}

function render() {
  const all = visibleItems();
  for (const tab of document.querySelectorAll('.tab')) {
    const n = all.filter((i) => (tab.dataset.view === 'purchased' ? i.purchased_at : !i.purchased_at)).length;
    $('.count', tab).textContent = n ? `(${n})` : '';
    tab.classList.toggle('active', tab.dataset.view === view);
  }
  renderFilters();

  const list = filtered();
  const ul = $('#items');
  ul.innerHTML = '';
  const empty = $('#empty');
  empty.hidden = list.length > 0;
  const hasAny = visibleItems().some(inView);
  empty.textContent = hasAny
    ? 'No items match these filters.'
    : view === 'purchased'
      ? 'Nothing marked as purchased yet.'
      : 'Nothing here yet. Share a product page to this app, or paste a link above.';

  const total = list.reduce((sum, i) => sum + (i.price || 0), 0);
  $('#summary').textContent = list.length ? `${list.length} item${list.length > 1 ? 's' : ''} · ${money(total, list.find((i) => i.currency)?.currency)}` : '';

  for (const item of list) {
    const li = $('#item-tpl').content.firstElementChild.cloneNode(true);
    li.dataset.id = item.id;
    for (const a of li.querySelectorAll('a')) a.href = item.url;
    const img = $('img', li);
    if (item.image) img.src = item.image;
    else $('.thumb', li).classList.add('placeholder');
    img.onerror = () => $('.thumb', li).classList.add('placeholder');

    const store = item.merchant || item.site || '';
    $('.merchant', li).textContent = item.brand && !sameName(item.brand, store) ? `${store} · ${item.brand}` : store;
    $('.title', li).textContent = item.title || item.url;
    $('.meta', li).textContent = item.purchased_at
      ? `Purchased ${timeAgo(item.purchased_at)}`
      : [item.merchant ? '' : item.site, `added ${shortDate(item.created_at)}`, `checked ${timeAgo(item.last_checked)}`].filter(Boolean).join(' · ');
    $('.price', li).textContent = money(item.price, item.currency);

    const change = $('.change', li);
    if (item.price && item.original_price && item.price !== item.original_price) {
      const pct = ((item.price - item.original_price) / item.original_price) * 100;
      change.textContent = `${pct < 0 ? '▼' : '▲'} ${Math.abs(pct).toFixed(0)}% since added (${money(item.original_price, item.currency)})`;
      change.className = `change ${pct < 0 ? 'down' : 'up'}`;
    } else if (item.price && item.lowest_price && item.lowest_price < item.price) {
      change.textContent = `low ${money(item.lowest_price, item.currency)}`;
    }
    if (!item.purchased_at && item.target_price && item.price && item.price <= item.target_price) li.classList.add('hit');
    if (item.target_price) {
      const t = document.createElement('span');
      t.className = 'target';
      t.textContent = `target ${money(item.target_price, item.currency)}`;
      $('.price-row', li).append(t);
    }
    if (item.available === 0) li.classList.add('oos');
    if (item.purchased_at) li.classList.add('purchased');

    sparkline($('.spark', li), item.history || []);
    const status = $('.status', li);
    if (!item.purchased_at) {
      if (item.status === 'pending') status.textContent = 'Checking price…';
      else if (item.available === 0) status.textContent = 'Out of stock';
      else if (item.error) status.textContent = item.error;
    }
    $('.notes', li).textContent = item.notes || '';
    $('.more', li).onclick = () => openMenu(item);
    ul.append(li);
  }
}

async function load() {
  items = await api('/api/items');
  render();
}

const replaceItem = (updated) => (items = items.map((i) => (i.id === updated.id ? updated : i)));
const nameOf = (item) => (item.title ? `“${item.title.slice(0, 50)}”` : 'Item');

async function refreshOne(item) {
  const li = document.querySelector(`.item[data-id="${item.id}"]`);
  li?.classList.add('busy');
  try {
    const updated = await api(`/api/items/${item.id}/refresh`, { method: 'POST' });
    replaceItem(updated);
    render();
    toast(updated.price ? `Price: ${money(updated.price, updated.currency)}` : updated.error || 'Updated');
  } catch (err) {
    toast(err.message, { error: true });
  } finally {
    li?.classList.remove('busy');
  }
}

async function setPurchased(item, purchased) {
  try {
    replaceItem(await api(`/api/items/${item.id}`, { method: 'PATCH', body: { purchased } }));
    render();
    toast(purchased ? `${nameOf(item)} moved to Purchased` : `${nameOf(item)} is back on your wishlist`, {
      undo: () => setPurchased(item, !purchased),
    });
  } catch (err) {
    toast(err.message, { error: true });
  }
}

// Removal hides the item at once and only deletes it on the server once the Undo window has passed.
function removeItem(item) {
  const commit = () => {
    pendingDeletes.delete(item.id);
    items = items.filter((i) => i.id !== item.id);
    api(`/api/items/${item.id}`, { method: 'DELETE' }).catch((err) => {
      toast(`Couldn't remove: ${err.message}`, { error: true });
      load();
    });
  };
  pendingDeletes.set(item.id, setTimeout(commit, 6000));
  render();
  toast(`${nameOf(item)} removed`, {
    ms: 6000,
    undo: () => {
      clearTimeout(pendingDeletes.get(item.id));
      pendingDeletes.delete(item.id);
      render();
    },
  });
}

// If the app is closed during the Undo window, finish the removals now.
function flushDeletes() {
  for (const [id, timer] of pendingDeletes) {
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

function openMenu(item) {
  menuItem = item;
  const menu = $('#menu');
  $('.sheet-title', menu).textContent = [item.merchant, item.title].filter(Boolean).join(' · ') || item.url;
  $('[value=purchased]', menu).hidden = Boolean(item.purchased_at);
  $('[value=unpurchased]', menu).hidden = !item.purchased_at;
  $('[value=refresh]', menu).hidden = Boolean(item.purchased_at);
  menu.returnValue = '';
  menu.showModal();
}

$('#menu').addEventListener('close', () => {
  const item = menuItem;
  menuItem = null;
  if (!item) return;
  const actions = {
    open: () => window.open(item.url, '_blank', 'noopener'),
    refresh: () => refreshOne(item),
    edit: () => openEdit(item),
    share: () => shareItem(item),
    purchased: () => setPurchased(item, true),
    unpurchased: () => setPurchased(item, false),
    delete: () => removeItem(item),
  };
  actions[$('#menu').returnValue]?.();
});
// Tapping outside the sheet closes it.
$('#menu').addEventListener('click', (e) => {
  if (e.target === e.currentTarget) e.currentTarget.close('cancel');
});

async function addItem(payload) {
  toast('Adding… fetching price', { ms: 30000 });
  const item = await api('/api/items', { method: 'POST', body: payload });
  items = [item, ...items.filter((i) => i.id !== item.id)];
  if (item.purchased_at) view = 'purchased';
  else view = 'wishlist';
  render();
  const from = item.merchant ? ` from ${item.merchant}` : '';
  toast(
    item.duplicate
      ? `${nameOf(item)} is already on your list (price refreshed)`
      : `${nameOf(item)}${from} added${item.price ? ` at ${money(item.price, item.currency)}` : ''}`
  );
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
  if (action === 'delete') return removeItem(item);
  if (action !== 'save') return;
  try {
    const body = { title: f.title.value, notes: f.notes.value, target_price: f.target_price.value };
    if (f.merchant.value.trim() !== (item.merchant || '')) body.merchant = f.merchant.value;
    if (f.brand.value.trim() !== (item.brand || '')) body.brand = f.brand.value;
    if (f.price.value) body.price = f.price.value;
    replaceItem(await api(`/api/items/${item.id}`, { method: 'PATCH', body }));
    render();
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

async function start() {
  try {
    await api('/api/session');
  } catch {
    return; // showLogin() already called; the share (if any) is handled after sign-in.
  }
  showApp();
  await load();
  await handleShare();
}

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !$('#app').hidden) load().catch(() => {});
});
start();
