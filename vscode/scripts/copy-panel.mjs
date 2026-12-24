// Copies the BDD panel page from the plugin's web/ folder into dist/. The page is the same file the
// OpenIDEA plugin shows; src/panel.ts adds the VS Code theme, the host bridge and the content policy.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
mkdirSync(join(root, 'dist'), { recursive: true });
copyFileSync(join(root, '..', 'web', 'index.html'), join(root, 'dist', 'panel.html'));
console.log('copied panel.html');
