// Unit tests for the wasm bridge: the engine answers the same requests the extension sends, and its
// results match the plugin's own tests. Run with `npm run test:unit`, after the engine is built.

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { EngineError, PlaywrightEngine } from '../../src/engine';

const root = path.resolve(__dirname, '..', '..', '..');
const engine = PlaywrightEngine.load(path.join(root, 'dist', 'engine.wasm'));
const LIB_RS = fs.readFileSync(path.join(root, '..', 'src', 'lib.rs'), 'utf8');

const STEPS = `import { createBdd } from 'playwright-bdd';
const { Given, When, Then } = createBdd();
Given('I open the shop', async () => {});
When('I add {string} to the basket', async () => {});
When(/^I remove the (\\w+) from the basket$/, async () => {});
Then('the basket shows {int} items', async () => {});
`;

test('definitions are found in TypeScript step files and matched to a feature step', () => {
  engine.reset();
  assert.equal(engine.scan('/p/steps/shop.ts', STEPS), 4);
  const feature = 'Feature: Shop\n  Scenario: Adding\n    Given I open the shop\n    When I add "apple" to the basket\n    Then the basket shows 1 items\n';
  assert.deepEqual(engine.definitions(feature, 2), [{ path: '/p/steps/shop.ts', line: 2, column: 0 }]);
  assert.equal(engine.definitions(feature, 3)[0].line, 3);
  assert.equal(engine.definitions(feature, 4)[0].line, 5);
  assert.deepEqual(engine.definitions(feature, 0), [], 'a header line has no step');
  assert.equal(engine.markers('/p/features/shop.feature', feature).length, 3);
});

test('a regular expression step matches its text', () => {
  engine.reset();
  engine.scan('/p/steps/shop.ts', STEPS);
  const feature = 'Feature: Shop\n  Scenario: Removing\n    When I remove the apple from the basket\n';
  assert.equal(engine.definitions(feature, 2)[0].line, 4);
});

test('the panel tree counts steps and matched steps', () => {
  engine.reset();
  engine.scan('/p/steps/shop.ts', STEPS);
  const feature = 'Feature: Shop\n  Scenario: Removing\n    When I remove the apple from the basket\n    And nothing matches\n';
  const reply = engine.tree([{ path: '/p/features/shop.feature', text: feature }], 'Removing');
  assert.equal(reply.type, 'tree');
  assert.equal(reply.payload.steps, 2);
  assert.equal(reply.payload.matched, 1);
  assert.equal(reply.payload.defs, 4);
  assert.deepEqual(reply.payload.run, { running: true, scenario: 'Removing' });
  assert.equal(reply.payload.features[0].scenarios[0].steps[0].definitions[0].line, 5);
  assert.equal(reply.payload.message, '');
  assert.equal(engine.tree([], null).payload.message, 'No .feature files in this project.');
});

test('lenses: a Run Feature lens on the Feature line and a Run lens on each scenario', () => {
  const lenses = engine.lenses('/p/a.feature', '@smoke\nFeature: Shop\n  Scenario: A\n    Given x\n  Scenario Outline: B\n    Given <y>\n');
  assert.deepEqual(lenses, [
    { line: 1, kind: 'feature', name: 'Shop' },
    { line: 2, kind: 'scenario', name: 'A' },
    { line: 4, kind: 'scenario', name: 'B' },
  ]);
});

test('the run plan has the bddgen and playwright arguments and the configuration id', () => {
  const plan = engine.plan('scenario', 'Adding an apple', '/p/features/shop.feature', '/p/examples/api/playwright.config.ts', '/p', '/store/step-reporter.js');
  assert.equal(plan.id, 'playwright-examples-api');
  assert.equal(plan.grep, 'Adding an apple');
  assert.deepEqual(plan.bddgenArgs, ['bddgen']);
  assert.deepEqual(plan.playwrightArgs, ['playwright', 'test', '--reporter=list,json,/store/step-reporter.js', '--grep', 'Adding an apple']);
});

test('a feature plan greps its spec file and the feature name, as the plugin does', () => {
  const plan = engine.plan('feature', 'Shop basket', '/p/features/shop.feature', '/p/playwright.config.ts', '/p', null);
  assert.equal(plan.id, 'playwright-root');
  assert.equal(plan.grep, '(^| |/)shop\\.feature\\S* Shop basket ');
  assert.equal(plan.playwrightArgs[2], '--reporter=list,json');
});

test('an unnamed scenario or feature is refused with the plugin message', () => {
  assert.throws(
    () => engine.plan('scenario', '  ', '/p/a.feature', '/p/playwright.config.ts', '/p', null),
    (error: unknown) => error instanceof EngineError && error.message === 'This scenario has no name to filter by.',
  );
});

test('the step reporter source is the plugin\'s own', () => {
  const start = LIB_RS.indexOf('const STEP_REPORTER_SOURCE: &str = r#"') + 'const STEP_REPORTER_SOURCE: &str = r#"'.length;
  const end = LIB_RS.indexOf('"#;', start);
  assert.equal(engine.reporterSource(), LIB_RS.slice(start, end));
});

test('a Playwright JSON report paints the steps it ran', () => {
  const report = JSON.stringify({
    suites: [
      {
        title: 'shop.feature',
        specs: [
          {
            title: 'Removing the apples',
            tests: [
              {
                results: [
                  {
                    status: 'failed',
                    steps: [
                      { title: 'Given I have 3 apples in my basket' },
                      { title: 'When I remove the apple from the basket' },
                      { title: 'And I do something nobody defined', error: { message: 'boom' } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
    errors: [],
  });
  const summary = engine.results(report);
  assert.equal(summary.failed, 1);
  assert.equal(summary.passed, 0);
  assert.equal(summary.error, null);
  const feature = 'Feature: Shop basket\n\n  Scenario: Removing the apples\n    Given I have 3 apples in my basket\n    When I remove the apple from the basket\n    And I do something nobody defined\n';
  assert.deepEqual(engine.statuses(feature), [
    { line: 3, status: 'passed' },
    { line: 4, status: 'passed' },
    { line: 5, status: 'failed' },
  ]);
});

test('a report that is not JSON paints nothing and reports no error', () => {
  const summary = engine.results('');
  assert.equal(summary.passed, 0);
  assert.equal(summary.failed, 0);
  assert.deepEqual(summary.tests, []);
});

test('the formatter aligns the feature like the plugin formatter', () => {
  const text = 'Feature: Unformatted\nScenario: Spacing\n      Given I open the shop\n\n\n\n    When I add "pear" to the basket\n';
  // The same output as the plugin's formatter (src/format.rs): indentation by section, at most one
  // blank line in a row; no blank line is added before a scenario.
  assert.equal(
    engine.format(text, 2, true),
    'Feature: Unformatted\n  Scenario: Spacing\n    Given I open the shop\n\n    When I add "pear" to the basket\n',
  );
});

test('package helpers: dependencies, entry files, relative imports and resolution', () => {
  assert.deepEqual(engine.dependencies('{"dependencies":{"a":"1"},"devDependencies":{"b":"2"}}'), ['a', 'b']);
  assert.deepEqual(engine.entryFiles('{"exports":{".":{"import":"./dist/index.mjs"}}}', 'node_modules/x'), ['node_modules/x/dist/index.mjs']);
  assert.deepEqual(engine.imports("import { a } from './steps.js';\nconst b = require('./b');\nimport x from 'external';\n"), ['./steps.js', './b']);
  assert.deepEqual(engine.resolve('node_modules/x/dist/a.js', './b.mjs'), ['node_modules/x/dist/b.mjs']);
});

test('a bad request is an error, not a crash', () => {
  assert.throws(() => engine.request('no-such-op'), EngineError);
});

test('only step lines take a breakpoint', () => {
  const feature = [
    '@tag', 'Feature: Shop', '  # a comment', '', '  Background:', '    Given a shop',
    '  Scenario: Adding', '    When I add', '      """', '      Then not a step', '      """',
    '  Scenario Outline: Many', '    Then <n> items', '      | a |', '    Examples:', '      | n |', '      | 1 |',
  ].join('\n');
  assert.deepEqual(engine.stepLines(feature), [5, 7, 12]);
  assert.deepEqual(engine.stepLines('# language: tr\nÖzellik: Giriş\n  Senaryo: x\n    Diyelim ki giriş\n    Ve devam\n'), [3, 4]);
});
