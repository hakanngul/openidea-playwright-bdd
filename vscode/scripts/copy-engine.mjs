// Copies the compiled engine next to the bundle, where the extension loads it from.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const from = join(root, 'engine', 'target', 'wasm32-unknown-unknown', 'release', 'playwright_bdd_engine.wasm');
mkdirSync(join(root, 'dist'), { recursive: true });
copyFileSync(from, join(root, 'dist', 'engine.wasm'));
console.log('copied engine.wasm');
