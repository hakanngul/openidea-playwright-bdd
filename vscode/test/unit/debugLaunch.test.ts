import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { debugLaunchSettings } from '../../src/debugLaunch';

function project(files: Record<string, unknown>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'debug-launch-'));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return root;
}

const ARGS = ['playwright', 'test', '--grep', 'Eating'];

test('runs the Playwright CLI with node, found above the Playwright folder', () => {
  const root = project({ 'node_modules/@playwright/test/cli.js': '', 'e2e/playwright.config.ts': '' });
  const settings = debugLaunchSettings(path.join(root, 'e2e'), root, ARGS, { PATH: '/usr/bin' });
  assert.equal(settings.runtimeExecutable, 'node');
  assert.deepEqual(settings.runtimeArgs, [path.join(root, 'node_modules/@playwright/test/cli.js'), ...ARGS.slice(1)]);
  const dirs = settings.env.PATH?.split(path.delimiter);
  assert.equal(dirs?.[0], path.join(root, 'e2e', 'node_modules', '.bin'), 'npx put local tools on the PATH');
  assert.ok(dirs?.includes(path.join(root, 'node_modules', '.bin')));
  assert.equal(dirs?.at(-1), '/usr/bin');
  fs.rmSync(root, { recursive: true, force: true });
});

test('uses the playwright package when @playwright/test is not installed', () => {
  const root = project({ 'node_modules/playwright/cli.js': '' });
  const settings = debugLaunchSettings(root, root, ARGS, {});
  assert.equal(settings.runtimeArgs[0], path.join(root, 'node_modules/playwright/cli.js'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('falls back to npx when the CLI is not in node_modules', () => {
  const root = project({ 'package.json': {} });
  const settings = debugLaunchSettings(root, root, ARGS, { PATH: '/usr/bin' });
  assert.equal(settings.runtimeExecutable, 'npx');
  assert.deepEqual(settings.runtimeArgs, ARGS);
  assert.deepEqual(settings.env, {});
  fs.rmSync(root, { recursive: true, force: true });
});

test('reads no third-party source maps, except those of packages that can hold steps', () => {
  const root = project({
    'package.json': { dependencies: { 'testfly-pw-core': '1' }, devDependencies: { '@playwright/test': '1', 'playwright-bdd': '1', typescript: '5' } },
    'e2e/package.json': { devDependencies: { '@acme/steps': '1', '@types/node': '20' } },
  });
  const settings = debugLaunchSettings(path.join(root, 'e2e'), root, ARGS, {});
  const included = ['**/node_modules/@acme/steps/**', '**/node_modules/testfly-pw-core/**'];
  assert.deepEqual(settings.resolveSourceMapLocations, ['**', '!**/node_modules/**', ...included]);
  assert.deepEqual(settings.skipFiles, ['<node_internals>/**', '**/node_modules/**', ...included.map(glob => `!${glob}`)]);
  fs.rmSync(root, { recursive: true, force: true });
});
