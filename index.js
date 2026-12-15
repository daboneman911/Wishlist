import { openDb } from './src/db.js';
import { createServer } from './src/server.js';
import { startScheduler } from './src/tracker.js';
import { VERSION } from './src/version.js';

const config = {
  port: Number(process.env.PORT) || 3000,
  token: process.env.WISHLIST_TOKEN || '',
  dbFile: process.env.DB_FILE || './data/wishlist.db',
  refreshHours: Number(process.env.REFRESH_HOURS) || 6,
  notifyUrl: process.env.NOTIFY_URL || '',
  // Exchange rates for comparing stores that use different currencies (free, no key). Set to empty to turn off.
  ratesUrl: process.env.RATES_URL ?? 'https://api.frankfurter.dev/v1/latest',
};

if (!config.token) {
  console.warn('⚠️  WISHLIST_TOKEN is not set: anyone who can reach this server can edit your wishlist.');
}

const db = openDb(config.dbFile);
createServer(db, config).listen(config.port, () => {
  console.log(`Wishlist ${VERSION} running on http://localhost:${config.port} (prices checked every ${config.refreshHours}h)`);
});
startScheduler(db, config);
