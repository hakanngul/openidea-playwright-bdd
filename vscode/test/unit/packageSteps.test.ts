// Unit tests for the package scan: which packages are read, and that a project definition wins over
// a package definition.

import * as assert from 'node:assert/strict';
import * as path from 'node:path';
import { test } from 'node:test';
import { PlaywrightEngine } from '../../src/engine';
import { scanPackages } from '../../src/packageSteps';

const engine = PlaywrightEngine.load(path.resolve(__dirname, '..', '..', '..', 'dist', 'engine.wasm'));
const FEATURE = 'Feature: F\n  Scenario: S\n    Then the response status is 401\n    Given I open the shop\n';

test('an imported step library is read before a large package uses up the file limit', async () => {
  const files = new Map<string, string>([
    ['/p/package.json', '{"dependencies":{"aaa-big":"1","playwright-bdd":"1","zzz-steps":"1"}}'],
    ['/p/node_modules/aaa-big/package.json', '{"main":"f0.js"}'],
    ['/p/node_modules/zzz-steps/package.json', '{"main":"steps.js"}'],
    ['/p/node_modules/zzz-steps/steps.js', "Then('the response status is {int}', s);\nGiven('I open the shop', o);\n"],
  ]);
  for (let i = 0; i < 250; i++) {
    files.set(`/p/node_modules/aaa-big/f${i}.js`, `import './f${i + 1}.js';\n`);
  }
  engine.reset();
  engine.scan('/p/steps/shop.ts', "Given('I open the shop', f);\n");
  await scanPackages(engine, '/p', new Set(['zzz-steps']), async file => files.get(file));
  assert.equal(engine.definitions(FEATURE, 2)[0].path, '/p/node_modules/zzz-steps/steps.js');
  assert.deepEqual(engine.definitions(FEATURE, 3).map(d => d.path), ['/p/steps/shop.ts']);
  assert.deepEqual(engine.markers('/p/a.feature', FEATURE).map(m => m.path), [
    '/p/node_modules/zzz-steps/steps.js',
    '/p/steps/shop.ts',
  ]);
});
