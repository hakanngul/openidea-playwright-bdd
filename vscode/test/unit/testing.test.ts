import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { addSourceMaps, lineTable } from '../../src/featureMap';
import { isScenario, reportedTests } from '../../src/testReport';

const SPEC = `// Generated from: features/a.feature
import { test } from "../steps/fixtures.ts";
test('A', async ({ Given }) => {
  await Given('x');
  await Given('y');
});
const bddFileData = [ // bdd-data-start
  {"pwTestLine":3,"pickleLine":12,"steps":[{"pwStepLine":4,"gherkinStepLine":13},{"pwStepLine":5,"gherkinStepLine":9}]},
]; // bdd-data-end
`;

test('the line table of a generated spec maps its lines to the feature', () => {
  assert.deepEqual([...lineTable(SPEC)], [[3, 12], [4, 13], [5, 9]]);
});

test('a spec without a source map gets one, once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwbdd-map-'));
  try {
    const spec = path.join(dir, '.features-gen', 'features', 'a.feature.spec.js');
    fs.mkdirSync(path.dirname(spec), { recursive: true });
    fs.writeFileSync(spec, SPEC);
    assert.deepEqual(addSourceMaps(dir), []);
    const written = fs.readFileSync(spec, 'utf8');
    const map = JSON.parse(Buffer.from(written.split('base64,')[1], 'base64').toString());
    assert.deepEqual(map.sources, ['../../features/a.feature']);
    // Lines 1-2 unmapped; then feature lines 12, 13 and 9 (0-based 11, +1, -4).
    assert.equal(map.mappings, ';;AAWA;AACA;AAJA');
    addSourceMaps(dir);
    assert.equal(fs.readFileSync(spec, 'utf8'), written);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('report tests are matched to scenarios, outlines by their examples', () => {
  const result = (status: string) => ({ tests: [{ results: [{ status, duration: 5, error: status === 'failed' ? { message: '\x1b[31mboom\x1b[39m' } : undefined }] }] });
  const report = JSON.stringify({
    suites: [{ title: 'features/a.feature', suites: [{ title: 'F', specs: [{ title: 'A (x)', ...result('passed') }], suites: [{ title: 'Buy <n>', specs: [{ title: 'Example #1', ...result('failed') }] }] }] }],
  });
  const tests = reportedTests(report);
  assert.deepEqual(tests.map(found => [found.status, found.message]), [['passed', undefined], ['failed', 'boom']]);
  assert.ok(isScenario(tests[0], 'a.feature', 'A (x)'));
  assert.ok(!isScenario(tests[0], 'a.feature', 'A'));
  assert.ok(!isScenario(tests[0], 'b.feature', 'A (x)'));
  assert.ok(isScenario(tests[1], 'a.feature', 'Buy <n>'));
});
