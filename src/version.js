import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';

// The app's version, from package.json.
export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// A fingerprint of the web app's files. It changes whenever they do, so an open app can tell it is out of date.
export const BUILD = (() => {
  const dir = new URL('../public/', import.meta.url);
  const hash = createHash('sha256');
  for (const name of readdirSync(dir).sort()) {
    hash.update(name);
    hash.update(readFileSync(new URL(name, dir)));
  }
  return hash.digest('hex').slice(0, 12);
})();
