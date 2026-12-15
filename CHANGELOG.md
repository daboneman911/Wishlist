# Changelog

## 1.3.0 (2026-12-14)

- **Filter sheet:** the filter dropdowns are replaced by a full-screen *Filter* sheet: Sort By, Show only (in stock, on sale, lowest price yet, at or below target), Store, Brand, Color swatches, Price ranges and Added. Every option shows how many items it would give, and the button shows the result, e.g. "Show 6 items".
- **Search** your list by name, store, brand, colour, size or notes.
- Active filters show as chips under the search box. Tap one to remove it.
- Your filters and sort are remembered between visits.
- **Colours** are detected from store pages (product data, Shopify colour option, Nike) and can be edited under ✎ Edit.
- New sort: biggest discount.

## 1.2.1 (2026-12-14)

- Nike sale prices: the "% off" badge now works on Nike, which keeps its regular price in the page's app data. A size you pick keeps the badge when it's sold at the sale price.

## 1.2.0 (2026-12-14)

- **Your size:** pick a size on an item and its price, stock and alerts follow that size at every store. You get a notification when it comes back in stock. Sizes come from Shopify stores and stores that publish sizes in their product data. "US 10", "10.0" and "M 10 / W 11.5" are treated as the same size.
- **Detail screen:** tap an item to see a price chart with one line per store (touch or hover to read every store's price on a date), the lowest and highest prices, every price change, all stores, notes and actions.
- **Real sales:** when a store shows a crossed-out regular price, the item gets a "% off" badge. "Lowest price yet" appears when the price is the lowest it has been.

## 1.1.1 (2026-12-14)

- The installed app updates itself: when you switch back to it and a newer version is on the server, it reloads. It no longer keeps running old files from the browser's cache.

## 1.1.0 (2026-12-14)

- Compare the same item across stores. An item can hold links from several stores; its card shows each store's price (converted between currencies) and stars the cheapest.
- Add another store from the item menu, combine two items, or let a new link join a matching item automatically (same barcode, part number or style code).
- "Find at other stores" opens a Google Shopping search for the item.
- Price-drop alerts for an item with several stores fire only when a store becomes the cheapest.
- The version number is shown at the bottom of the app, and the Pi update script reports it.
- App updates show up straight away instead of after up to an hour.

## 1.0.0

- Self-hosted wishlist with share-sheet capture (Android web app, iPhone Shortcut) and automatic price tracking with history and push alerts.
- Store and brand names, filters by store, brand and date added, item menu, *Purchased* tab, undoable removal.
- Raspberry Pi setup and update scripts with Tailscale HTTPS.
