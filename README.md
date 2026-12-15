# Wishlist

A self-hosted wishlist. You send product pages to it from your phone's **share sheet**, and it **re-checks prices automatically**, keeping a price history and (optionally) sending you a push notification when a price drops.

- **Android:** install the web app and it appears in the share sheet.
- **iPhone/iPad:** Apple doesn't let web apps join the share sheet, so a 1-minute Shortcut fills that role (below).
- **Prices:** the server reads the product data that most stores publish for Google Shopping (schema.org JSON-LD, OpenGraph, microdata). It uses the store's product JSON on Shopify stores and reads the buy box on Amazon. By default it checks every 6 hours.
- **Store names:** each item shows where it's from (Nike, Kith, END., SSENSE…), and you can filter or sort by store. Each item also shows its brand (a Nike shoe bought from Kith shows "KITH · NIKE"), and you can filter by brand and by when you added it. Names come from a list of well-known stores, then the page's own site name, then the web address. You can rename a store via ✎ Edit; clear the field to go back to automatic.
- **Same item at several stores:** add another store's link to an item (⋯ → *Add another store*) and the item shows every store's price, with the cheapest starred. *Find at other stores* opens a Google Shopping search for the item, by its style code (e.g. `DD1391-100`) when it has one. When you add a link whose barcode, part number or style code matches an item already on your list from a different store, it joins that item automatically (with Undo). If you add a store whose product code doesn't match, you get a warning. Prices in other currencies are converted with daily exchange rates from [Frankfurter](https://frankfurter.dev) to pick the cheapest. Target prices, notes and *purchased* apply to all of an item's stores, and you only get a price-drop alert when a store becomes the cheapest.
- **Sizes, sales and details:** tap an item for its detail screen: a price chart per store, the lowest and highest prices, and every change. Pick your size there and the price, stock and alerts follow it at every store, including a *back in stock* notification. A "% off" badge shows when the store has the item marked down from its regular price, and "Lowest price yet" when it's the cheapest it has been.
- **Search and filters:** search your list, or tap *Filter* to sort and filter by store, brand, colour, price, date added, or to show only items that are in stock, on sale, at their lowest price or at your target. Filters are remembered and shown as chips you can tap to remove.
- **Managing items:** the **⋯** button on each item lets you open it in the store, check the price now, edit it, share or copy the link, mark it as purchased (it moves to a *Purchased* tab and stops being price-checked), or remove it. A removal can be undone for a few seconds.
- **Extras:** target-price alerts, notes, price-history sparkline, out-of-stock detection, de-duplication (tracking junk like `utm_*` is stripped, and Amazon links collapse to `/dp/ASIN`), and a manual price override for sites that block automatic checks.

There are no dependencies: it needs only Node.js 22.13 or newer (it uses the built-in SQLite).

## 1. Run the server

### On a Raspberry Pi (recommended)

You need a Pi 3, 4, 5 or Zero 2 W running Raspberry Pi OS. On the Pi, or over SSH, run:

```bash
sudo apt install -y git
git clone https://github.com/daboneman911/Wishlist.git ~/wishlist
cd ~/wishlist
sudo ./deploy/pi-setup.sh
```

The script installs Node.js 22 (if needed), creates your access code, and sets the app to run in the background and restart on boot. It also installs [Tailscale](https://tailscale.com), which gives the Pi a private HTTPS address like `https://raspberrypi.tail1234.ts.net` that only your own devices can open.

It's safe alongside other things on the Pi. If Tailscale already serves something (e.g. Home Assistant), the wishlist gets its own port, e.g. `https://raspberrypi.tail1234.ts.net:8443`. It never changes the Pi's DNS settings, so Pi-hole is unaffected. If another app already uses port 3000, the wishlist picks a free port. At the end it prints the address and your access code.

- When it asks, open the Tailscale link and sign in (a free account). If it asks you to enable HTTPS, open that link too.
- On your phone, install the **Tailscale** app and sign in with the same account. You need it running to reach the wishlist.
- **To update later:** `cd ~/wishlist && ./deploy/pi-update.sh`. It tells you which version you went from and to. The version you're running is shown at the bottom of the app, and [CHANGELOG.md](CHANGELOG.md) lists what changed.
- **To see logs:** `journalctl -u wishlist -f`. **To change settings:** edit `~/wishlist/.env`, then run `sudo systemctl restart wishlist`.
- Your list is stored in `~/wishlist/data/wishlist.db`. Copy that file to back it up.

### On any other machine

```bash
cp .env.example .env              # then edit WISHLIST_TOKEN
export $(grep -v '^#' .env | xargs)
npm start                         # http://localhost:3000
```

Or with Docker:

```bash
docker build -t wishlist .
docker run -d --name wishlist -p 3000:3000 -v wishlist-data:/data \
  -e WISHLIST_TOKEN=your-long-random-code wishlist
```

| Variable | Default | Purpose |
|---|---|---|
| `WISHLIST_TOKEN` | *(none)* | Access code for the app and the share shortcut. **Set this.** |
| `REFRESH_HOURS` | `6` | How often each price is re-checked |
| `NOTIFY_URL` | *(none)* | Push alerts on price drops and target hits (see below) |
| `RATES_URL` | Frankfurter | Exchange rates for comparing stores in different currencies. Set it empty to turn it off |
| `PORT` | `3000` | HTTP port |
| `DB_FILE` | `./data/wishlist.db` | SQLite database location |

### Making it reachable from your phone

The share sheet has to reach the server over **HTTPS**. Installing the web app and using the Android share target both require it. Pick one of these:

- **Easiest (home server or always-on computer):** [Tailscale](https://tailscale.com). Install it on the server and your phone, then run `tailscale serve 3000`. You get a private `https://<machine>.<tailnet>.ts.net` URL that only your devices can reach.
- **Cloud host:** deploy the Dockerfile to Fly.io, Railway, Render or a small VPS. Mount a persistent volume at `/data`, because the database lives there.
- **Cloudflare Tunnel** (`cloudflared tunnel --url http://localhost:3000`) also works.

The server must stay running for prices to update automatically.

## 2. Set up sharing

### Android (Chrome)
1. Open your wishlist URL in Chrome and sign in with your access code.
2. Open the menu (⋮) and tap **Install app** (or **Add to Home screen**).
3. In any app or website, tap **Share** and pick **Wishlist**. The item is added and its price is fetched right away.

### iPhone / iPad (Shortcuts)
1. In Safari, open your wishlist URL, sign in, and tap **Share → Add to Home Screen** to get the app itself.
2. Open the **Shortcuts** app and tap **+** to create a new shortcut named “Add to Wishlist”.
3. Tap the **ⓘ** (details) button, turn on **Show in Share Sheet**, and set the accepted types to **URLs** (and **Safari web pages**).
4. Add these actions:
   1. **Get URLs from Input** (input: *Shortcut Input*)
   2. **Get Contents of URL**
      - URL: `https://YOUR-SERVER/api/items`
      - Method: **POST**
      - Headers: `Authorization` = `Bearer YOUR_WISHLIST_TOKEN`
      - Request Body: **JSON**, with key `url` (Text) = the *URLs* variable from step 1
   3. **Get Dictionary Value** for key `title` in *Contents of URL*
   4. **Show Notification**: “Added: *Dictionary Value*”
5. In Safari, Amazon, Etsy or any app: tap **Share → Add to Wishlist**.

### Desktop
Paste a link into the box at the top of the app. You can also make a bookmarklet with your own server URL:
```
javascript:location.href='https://YOUR-SERVER/share?url='+encodeURIComponent(location.href)+'&title='+encodeURIComponent(document.title)
```

## 3. Price-drop notifications (optional)

The easiest option is [ntfy](https://ntfy.sh), which is free and needs no account:
1. Install the ntfy app on your phone and subscribe to a hard-to-guess topic, e.g. `wishlist-7f3k9q2x`.
2. Set `NOTIFY_URL=https://ntfy.sh/wishlist-7f3k9q2x` on the server.

You'll get a push notification when any price drops, and another when a price reaches the target you set on an item (✎ → “Alert me when the price is at or below”). Tapping the notification opens the product page.

## How price checking works and its limits

When an item is added, and every `REFRESH_HOURS` after that, the server downloads the page and looks for a price in this order:

1. **Shopify** product JSON. This is exact and includes the variant you picked.
2. **schema.org JSON-LD** `Product` → `Offer`/`AggregateOffer`, which most large retailers publish. In-stock offers are preferred.
3. **OpenGraph / product meta tags** (`product:price:amount`).
4. **Microdata** (`itemprop="price"`).
5. **Amazon**: the buy-box price.

A price is recorded in the history only when it changes.

**Limits:** some big retailers, Amazon especially, use bot protection and may block automatic checks some or all of the time, more often from cloud/datacenter IP addresses than from a home connection. When that happens the item shows a note, and you can enter the price by hand. Sites that build their prices entirely in the browser with JavaScript may also show no price. Home hosting (e.g. Tailscale) tends to work best.

## API

All endpoints need `Authorization: Bearer <WISHLIST_TOKEN>` (or the session cookie the web app sets).

| Method | Path | Body | |
|---|---|---|---|
| `GET` | `/api/items` | | All items with price history |
| `POST` | `/api/items` | `{url}` or `{text}` (a URL is extracted from the text), optional `title`, `notes`, `group_with` | Add an item and fetch its price. `group_with: <id>` adds the link as another store for that item |
| `PATCH` | `/api/items/:id` | any of `title`, `merchant`, `brand`, `color`, `notes`, `target_price`, `size`, `price`, `purchased`, `ungroup` | Edit an item (`price` is a manual override; `merchant: ""` returns to auto-detection; `purchased: true/false`) |
| `DELETE` | `/api/items/:id` | | Remove an item |
| `POST` | `/api/items/:id/refresh` | | Re-check one price now |
| `POST` | `/api/refresh-all` | | Re-check everything in the background |
| `GET` | `/api/rates` | | Exchange rates used for comparing currencies |

## Development

```bash
npm run dev   # auto-restart on changes
npm test      # unit tests for price extraction + end-to-end API tests against a fake shop
```
