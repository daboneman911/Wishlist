const $ = (sel, el = document) => el.querySelector(sel);
let items = [];
let editing = null;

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
  const units = [['day', 86400], ['hour', 3600], ['minute', 60]];
  for (const [name, s] of units) {
    if (secs >= s) {
      const n = Math.floor(secs / s);
      return `${n} ${name}${n > 1 ? 's' : ''} ago`;
    }
  }
}

let toastTimer;
function toast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.className = isError ? 'error' : '';
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 5000);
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
  const max = Math.max(...prices);
  const range = max - min || 1;
  const pts = prices.map((p, i) => `${(i / (prices.length - 1)) * 100},${22 - ((p - min) / range) * 20}`);
  const ns = 'http://www.w3.org/2000/svg';
  const line = document.createElementNS(ns, 'polyline');
  line.setAttribute('points', pts.join(' '));
  line.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.append(line);
  const title = document.createElementNS(ns, 'title');
  title.textContent = history.map((h) => `${h.checked_at.slice(0, 10)}: ${money(h.price, h.currency)}`).join('\n');
  svg.append(title);
}

function sorted() {
  const list = [...items];
  const drop = (i) => (i.original_price && i.price ? (i.price - i.original_price) / i.original_price : 0);
  const sorters = {
    new: () => 0,
    drop: (a, b) => drop(a) - drop(b),
    'price-asc': (a, b) => (a.price ?? Infinity) - (b.price ?? Infinity),
    'price-desc': (a, b) => (b.price ?? -1) - (a.price ?? -1),
  };
  return list.sort(sorters[$('#sort').value]);
}

function render() {
  const ul = $('#items');
  ul.innerHTML = '';
  $('#empty').hidden = items.length > 0;
  const total = items.reduce((sum, i) => sum + (i.price || 0), 0);
  const currency = items.find((i) => i.currency)?.currency;
  $('#summary').textContent = items.length ? `${items.length} item${items.length > 1 ? 's' : ''} · ${money(total, currency)}` : '';

  for (const item of sorted()) {
    const li = $('#item-tpl').content.firstElementChild.cloneNode(true);
    li.dataset.id = item.id;
    for (const a of li.querySelectorAll('a')) a.href = item.url;
    const img = $('img', li);
    if (item.image) img.src = item.image;
    else $('.thumb', li).classList.add('placeholder');
    img.onerror = () => $('.thumb', li).classList.add('placeholder');

    $('.title', li).textContent = item.title || item.url;
    $('.meta', li).textContent = `${item.site || ''} · checked ${timeAgo(item.last_checked)}`;
    $('.price', li).textContent = money(item.price, item.currency);

    const change = $('.change', li);
    if (item.price && item.original_price && item.price !== item.original_price) {
      const pct = ((item.price - item.original_price) / item.original_price) * 100;
      change.textContent = `${pct < 0 ? '▼' : '▲'} ${Math.abs(pct).toFixed(0)}% since added (${money(item.original_price, item.currency)})`;
      change.className = `change ${pct < 0 ? 'down' : 'up'}`;
    } else if (item.price && item.lowest_price && item.lowest_price < item.price) {
      change.textContent = `low ${money(item.lowest_price, item.currency)}`;
    }
    if (item.target_price && item.price && item.price <= item.target_price) li.classList.add('hit');
    if (item.target_price) {
      const t = document.createElement('span');
      t.className = 'target';
      t.textContent = `target ${money(item.target_price, item.currency)}`;
      $('.price-row', li).append(t);
    }
    if (item.available === 0) li.classList.add('oos');

    sparkline($('.spark', li), item.history || []);
    const status = $('.status', li);
    if (item.status === 'pending') status.textContent = 'Checking price…';
    else if (item.available === 0) status.textContent = 'Out of stock';
    else if (item.error) status.textContent = item.error;
    $('.notes', li).textContent = item.notes || '';

    $('.refresh', li).onclick = () => refreshOne(item.id, li);
    $('.edit', li).onclick = () => openEdit(item);
    ul.append(li);
  }
}

async function load() {
  items = await api('/api/items');
  render();
}

async function refreshOne(id, li) {
  li?.classList.add('busy');
  try {
    const updated = await api(`/api/items/${id}/refresh`, { method: 'POST' });
    items = items.map((i) => (i.id === id ? updated : i));
    render();
    toast(updated.price ? `Price: ${money(updated.price, updated.currency)}` : updated.error || 'Updated');
  } catch (err) {
    toast(err.message, true);
  } finally {
    li?.classList.remove('busy');
  }
}

async function addItem(payload) {
  toast('Adding… fetching price');
  const item = await api('/api/items', { method: 'POST', body: payload });
  items = [item, ...items.filter((i) => i.id !== item.id)];
  render();
  const what = item.title ? `“${item.title.slice(0, 60)}”` : 'Item';
  toast(item.duplicate ? `${what} is already on your list (price refreshed)` : `${what} added${item.price ? ` at ${money(item.price, item.currency)}` : ''}`);
}

function openEdit(item) {
  editing = item;
  const f = $('#edit-form').elements;
  f.title.value = item.title || '';
  f.target_price.value = item.target_price ?? '';
  f.price.value = '';
  f.price.placeholder = item.price != null ? String(item.price) : '';
  f.notes.value = item.notes || '';
  $('#edit').showModal();
}

$('#edit').addEventListener('close', async () => {
  const action = $('#edit').returnValue;
  const f = $('#edit-form').elements;
  if (!editing) return;
  const id = editing.id;
  editing = null;
  try {
    if (action === 'delete') {
      if (!confirm('Remove this item from your wishlist?')) return;
      await api(`/api/items/${id}`, { method: 'DELETE' });
      items = items.filter((i) => i.id !== id);
    } else if (action === 'save') {
      const body = { title: f.title.value, notes: f.notes.value, target_price: f.target_price.value };
      if (f.price.value) body.price = f.price.value;
      const updated = await api(`/api/items/${id}`, { method: 'PATCH', body });
      items = items.map((i) => (i.id === id ? updated : i));
    }
    render();
  } catch (err) {
    toast(err.message, true);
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
    toast(err.message, true);
  }
});

$('#refresh-all').addEventListener('click', async () => {
  try {
    const { queued } = await api('/api/refresh-all', { method: 'POST' });
    toast(`Checking ${queued} price${queued === 1 ? '' : 's'} in the background…`);
    setTimeout(load, 15000);
  } catch (err) {
    toast(err.message, true);
  }
});

$('#sort').addEventListener('change', render);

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
    toast(err.message, true);
  }
}

async function start() {
  try {
    await api('/api/session');
  } catch {
    return; // showLogin() already called; the share (if any) will be retried after sign-in.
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
