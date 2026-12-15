import { scrape } from './scraper.js';

const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

function fmt(price, currency) {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: currency || 'USD' }).format(price);
  } catch {
    return `${price} ${currency || ''}`.trim();
  }
}

// Sends a push notification via ntfy (https://ntfy.sh) or any URL that accepts a text POST.
export async function notify(config, title, message, clickUrl) {
  if (!config.notifyUrl) return;
  try {
    await fetch(config.notifyUrl, {
      method: 'POST',
      headers: { Title: title.replace(/[^\x20-\x7e]/g, ''), Tags: 'moneybag', ...(clickUrl ? { Click: clickUrl } : {}) },
      body: message,
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    console.warn('Notification failed:', err.message);
  }
}

export async function refreshItem(db, id, config, { scrapeImpl = scrape } = {}) {
  const item = db.get(id);
  if (!item) return null;
  let data;
  try {
    data = await scrapeImpl(item.url);
  } catch (err) {
    return db.update(id, { status: 'error', error: err.message || String(err), last_checked: now() });
  }

  const fields = { last_checked: now(), error: null };
  // Only fill in title/image if the user hasn't set them (or they're empty).
  if (!item.title && data.title) fields.title = data.title.slice(0, 300);
  if (data.image) fields.image = data.image;
  // Keep a merchant name the user typed; otherwise use the best detected one.
  if (data.merchant && !item.merchant_locked) fields.merchant = data.merchant;
  if (data.brand && !item.brand_locked) fields.brand = String(data.brand).slice(0, 60);
  if (data.available != null) fields.available = data.available ? 1 : 0;
  if (data.codes?.length) fields.codes = data.codes.join(' ');

  if (data.price) {
    fields.status = 'ok';
    fields.price = data.price;
    fields.currency = data.currency || item.currency || 'USD';
    if (item.original_price == null) fields.original_price = data.price;
    fields.lowest_price = item.lowest_price == null ? data.price : Math.min(item.lowest_price, data.price);

    if (item.price !== data.price) {
      db.addHistory(id, data.price, fields.currency);
      fields.last_changed = now();
      const name = (fields.title || item.title || item.site || 'Item').slice(0, 80);
      const others = db.members(item).filter((m) => m.id !== id);
      const at = others.length ? ` at ${fields.merchant || item.merchant || item.site}` : '';
      // When the same product is tracked at several stores, only a drop to the best price is worth a notification.
      const beaten = others.some((m) => m.price != null && m.available !== 0 && m.currency === fields.currency && m.price < data.price);
      if (item.price != null && data.price < item.price && !beaten) {
        await notify(config, `Price drop${at}: ${name}`, `${fmt(item.price, fields.currency)} → ${fmt(data.price, fields.currency)}`, item.url);
      }
      if (item.target_price && data.price <= item.target_price && !(item.price <= item.target_price)) {
        await notify(config, `Target price hit${at}: ${name}`, `Now ${fmt(data.price, fields.currency)} (target ${fmt(item.target_price, fields.currency)})`, item.url);
      }
    }
  } else {
    fields.status = data.blocked ? 'blocked' : 'no_price';
    fields.error = data.blocked
      ? 'The site blocked the automatic check (bot protection). You can enter the price manually.'
      : 'Could not find a price on this page.';
  }
  return db.update(id, fields);
}

export function startScheduler(db, config) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const items = db.stale(config.refreshHours);
      if (items.length) console.log(`Refreshing ${items.length} item(s)…`);
      for (const item of items) {
        await refreshItem(db, item.id, config);
        // Be polite: spread requests out.
        await new Promise((r) => setTimeout(r, 2000 + Math.random() * 3000));
      }
    } catch (err) {
      console.error('Scheduler error:', err);
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 15_000);
  // Check every 15 minutes for items older than the refresh interval.
  return setInterval(tick, 15 * 60_000);
}
