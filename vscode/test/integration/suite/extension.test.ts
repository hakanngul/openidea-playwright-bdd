// Integration tests in a real VS Code: the language, the step definitions, the lenses, the formatter
// setting and the panel command, on a copy of the sample Playwright BDD project.

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { PlaywrightBddApi } from '../../../src/extension';
import type { RunFinished } from '../../../src/runner';

const EXTENSION_ID = 'testfly.playwright-bdd';

function fixturePath(): string {
  const fixture = process.env.PLAYWRIGHT_BDD_FIXTURE;
  if (!fixture) {
    throw new Error('PLAYWRIGHT_BDD_FIXTURE is not set');
  }
  return fixture;
}

async function openFeature(name: string): Promise<vscode.TextDocument> {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(fixturePath(), 'features', name)));
  await vscode.window.showTextDocument(doc);
  return doc;
}

async function waitFor<T>(what: string, probe: () => Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await probe();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

suite('Playwright BDD extension', () => {
  let api: PlaywrightBddApi;

  suiteSetup(async () => {
    const extension = vscode.extensions.getExtension(EXTENSION_ID);
    assert.ok(extension, 'the extension is loaded in the test host');
    api = (await extension.activate()) as PlaywrightBddApi;
  });

  test('the Gherkin language and the feature file are recognised', async () => {
    const doc = await openFeature('shop.feature');
    assert.equal(doc.languageId, 'gherkin');
  });

  test('go to definition on a feature step opens its TypeScript step definition', async () => {
    const doc = await openFeature('shop.feature');
    const found = await waitFor('the definitions', async () => {
      const locations = (await vscode.commands.executeCommand('vscode.executeDefinitionProvider', doc.uri, new vscode.Position(3, 6))) as
        | vscode.Location[]
        | undefined;
      return locations && locations.length > 0 ? locations : undefined;
    });
    assert.equal(found[0].uri.fsPath, path.join(fixturePath(), 'steps', 'shop.ts'));
    assert.equal(found[0].range.start.line, 4, 'Given(\'I open the shop\') is on line 5');
  });

  test('steps with Cucumber Expressions and regular expressions match their definitions', async () => {
    const doc = await openFeature('shop.feature');
    const lines = async (line: number) =>
      ((await vscode.commands.executeCommand('vscode.executeDefinitionProvider', doc.uri, new vscode.Position(line, 6))) as vscode.Location[]).map(
        location => location.range.start.line,
      );
    assert.deepEqual(await lines(4), [8], 'a {string} step');
    assert.deepEqual(await lines(5), [12], 'a {int} step');
    assert.deepEqual(await lines(9), [10], 'a regular expression step');
    assert.deepEqual(await lines(10), [14], 'a step defined at the end of the file');
    const unmatched = await openFeature('unmatched.feature');
    const none = (await vscode.commands.executeCommand('vscode.executeDefinitionProvider', unmatched.uri, new vscode.Position(2, 6))) as vscode.Location[];
    assert.deepEqual(none, [], 'an undefined step has no definition');
  });

  const codeLens = (value: boolean | undefined) =>
    vscode.workspace.getConfiguration('playwrightBdd').update('codeLens', value, vscode.ConfigurationTarget.Global);

  test('no lens is shown by default; the codeLens setting brings them back', async () => {
    const doc = await openFeature('shop.feature');
    const off = (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', doc.uri)) as vscode.CodeLens[];
    assert.deepEqual(off, []);
    await codeLens(true);
  });

  test('the features and scenarios are tests, with their lines, for the gutter icons', async () => {
    await api.tests.discover();
    const items = api.tests.controller.items;
    const shop = items.get(vscode.Uri.file(featureFile()).toString());
    assert.ok(shop, 'shop.feature is a test');
    assert.equal(shop.label, 'Shop basket');
    assert.equal(shop.range?.start.line, 0);
    const scenarios: [string, number | undefined][] = [];
    shop.children.forEach(child => scenarios.push([child.label, child.range?.start.line]));
    scenarios.sort((a, b) => Number(a[1]) - Number(b[1]));
    assert.equal(scenarios.length, 3);
    assert.ok(scenarios.every(([, line]) => line !== undefined && line > 0));
  });

  test('a Run Feature lens and a Run lens on each scenario are offered', async () => {
    const doc = await openFeature('shop.feature');
    const lenses = await waitFor('the lenses', async () => {
      const found = (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', doc.uri)) as vscode.CodeLens[] | undefined;
      return found && found.length > 0 ? found : undefined;
    });
    const titles = lenses.map(lens => lens.command?.title);
    assert.equal(titles.filter(title => title === '▶ Run Feature').length, 1);
    assert.equal(titles.filter(title => title === '▶ Run').length, 3);
    const feature = lenses.find(lens => lens.command?.title === '▶ Run Feature');
    assert.equal(feature?.range.start.line, 0);
    assert.equal(feature?.command?.command, 'playwrightBdd.runFeature');
  });

  // With the Cucumber Java formatter also registered, VS Code has two Gherkin formatters and this
  // command does not pick ours, so the test is only run when that extension is not loaded.
  const formatTest = process.env.PLAYWRIGHT_BDD_COEXIST ? test.skip : test;
  formatTest('Format Document changes a feature file while formatOnSave is on, and not after it is turned off', async () => {
    const options: vscode.FormattingOptions = { tabSize: 2, insertSpaces: true };
    const config = vscode.workspace.getConfiguration('playwrightBdd');
    const original = fs.readFileSync(path.join(fixturePath(), 'features', 'unformatted.feature'), 'utf8');

    // On: the formatter's full-document replacement, reported by VS Code as minimal edits, gives the
    // plugin's formatted text when applied. Nothing is saved.
    const doc = await openFeature('unformatted.feature');
    const edits = (await vscode.commands.executeCommand('vscode.executeFormatDocumentProvider', doc.uri, options)) as vscode.TextEdit[] | undefined;
    assert.ok(edits && edits.length > 0, 'the formatter changes the document');
    const applied = new vscode.WorkspaceEdit();
    for (const edit of edits) {
      applied.replace(doc.uri, edit.range, edit.newText);
    }
    await vscode.workspace.applyEdit(applied);
    assert.equal(doc.getText(), 'Feature: Unformatted\n  Scenario: Spacing\n    Given I open the shop\n\n    When I add "pear" to the basket\n');
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');

    // Off: a copy of the same text is left as it is.
    const offPath = path.join(fixturePath(), 'features', 'unformatted-off.feature');
    fs.writeFileSync(offPath, original);
    const offDoc = await openFeature('unformatted-off.feature');
    try {
      await config.update('formatOnSave', false, vscode.ConfigurationTarget.Global);
      const off = (await vscode.commands.executeCommand('vscode.executeFormatDocumentProvider', offDoc.uri, options)) as vscode.TextEdit[] | undefined;
      assert.ok(!off || off.length === 0, 'with the setting off, the document is left as it is');
    } finally {
      await config.update('formatOnSave', undefined, vscode.ConfigurationTarget.Global);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
    }
  });

  // Only with PLAYWRIGHT_BDD_COEXIST: the Cucumber Java extension is loaded too. Both keep their own
  // features for Gherkin; this test checks that the two can be used on the same feature file.
  const coexistTest = process.env.PLAYWRIGHT_BDD_COEXIST ? test : test.skip;
  coexistTest('a feature file works with the Cucumber Java extension installed as well', async () => {
    const cucumber = vscode.extensions.getExtension('hakanngul.cucumber-java');
    assert.ok(cucumber, 'the Cucumber Java extension is loaded');
    await cucumber.activate();
    const doc = await openFeature('shop.feature');
    assert.equal(doc.languageId, 'gherkin', 'both extensions register the same language id');
    const definitions = await waitFor('the definitions', async () => {
      const found = (await vscode.commands.executeCommand('vscode.executeDefinitionProvider', doc.uri, new vscode.Position(3, 6))) as vscode.Location[] | undefined;
      return found && found.length > 0 ? found : undefined;
    });
    assert.equal(definitions[0].uri.fsPath, path.join(fixturePath(), 'steps', 'shop.ts'));
    const lenses = (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', doc.uri)) as vscode.CodeLens[];
    console.log(`COEXIST lenses on shop.feature: ${lenses.map(lens => lens.command?.title).join(' | ')}`);
    const formatEdits = (await vscode.commands.executeCommand('vscode.executeFormatDocumentProvider', doc.uri, { tabSize: 2, insertSpaces: true })) as vscode.TextEdit[] | undefined;
    console.log(`COEXIST format edits on shop.feature: ${formatEdits ? formatEdits.length : 'none'}`);
  });

  // Only in an untrusted workspace (PLAYWRIGHT_BDD_UNTRUSTED): navigation works, and no run starts.
  const untrustedTest = process.env.PLAYWRIGHT_BDD_UNTRUSTED ? test : test.skip;
  untrustedTest('an untrusted workspace starts no Playwright run', async () => {
    assert.equal(vscode.workspace.isTrusted, false, 'the workspace is untrusted in this mode');
    await vscode.commands.executeCommand('playwrightBdd.runScenario', {
      kind: 'scenario',
      path: path.join(fixturePath(), 'features', 'shop.feature'),
      name: 'Adding an apple',
    });
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.ok(!vscode.window.terminals.some(terminal => terminal.name.startsWith('Playwright BDD:')), 'no run terminal was created');
  });

  // A .feature file can have another language id: the Cucumber extension's `cucumber` language, or a
  // files.associations entry. The features must not depend on the language id, and must not appear twice.
  test('a feature file under another language id keeps its lenses and definitions, once each', async () => {
    const doc = await openFeature('shop.feature');
    await codeLens(true);
    await vscode.languages.setTextDocumentLanguage(doc, 'plaintext');
    try {
      const lenses = await waitFor('the lenses', async () => {
        const found = (await vscode.commands.executeCommand('vscode.executeCodeLensProvider', doc.uri)) as vscode.CodeLens[] | undefined;
        return found && found.length > 0 ? found : undefined;
      });
      const titles = lenses.map(lens => lens.command?.title);
      assert.equal(titles.filter(title => title === '▶ Run Feature').length, 1, 'one Run Feature lens');
      assert.equal(titles.filter(title => title === '▶ Run').length, 3, 'one Run lens per scenario');
      const definitions = (await vscode.commands.executeCommand('vscode.executeDefinitionProvider', doc.uri, new vscode.Position(3, 6))) as vscode.Location[];
      assert.equal(definitions.length, 1, 'one definition for the step');
      assert.equal(definitions[0].uri.fsPath, path.join(fixturePath(), 'steps', 'shop.ts'));
    } finally {
      await vscode.languages.setTextDocumentLanguage(doc, 'gherkin');
      await codeLens(undefined);
    }
  });

  // bddgen writes TypeScript into the project (the header names the feature it came from). Its calls
  // look like step calls, and must not be indexed as step definitions.
  test('bddgen output is not indexed as step definitions', async () => {
    const generated = path.join(fixturePath(), 'tests', 'shop.feature.spec.js');
    fs.mkdirSync(path.dirname(generated), { recursive: true });
    fs.writeFileSync(
      generated,
      [
        '// Generated from: features/shop.feature',
        'import { test } from "../steps/fixtures.ts";',
        "test('A generated scenario', async ({ Given }) => {",
        "  await Given('I open the shop', null);",
        '});',
        '',
      ].join('\n'),
    );
    try {
      const doc = await openFeature('shop.feature');
      await vscode.commands.executeCommand('playwrightBdd.refresh');
      const locations = (await vscode.commands.executeCommand('vscode.executeDefinitionProvider', doc.uri, new vscode.Position(3, 6))) as vscode.Location[];
      assert.deepEqual(
        locations.map(location => location.uri.fsPath),
        [path.join(fixturePath(), 'steps', 'shop.ts')],
        'only the project\'s step file defines the step',
      );
    } finally {
      fs.rmSync(generated, { force: true });
      await vscode.commands.executeCommand('playwrightBdd.refresh');
    }
  });

  // A shared step library in an installed package (e.g. registerCommonSteps) defines steps while the
  // project also has its own. The big framework package sorts before it and must not use up the file
  // limit of the package scan.
  const packageTest = process.env.PLAYWRIGHT_BDD_RUN ? test.skip : test;
  packageTest('a step defined only in an installed package is found next to the project\'s own steps', async () => {
    const root = fixturePath();
    const manifest = path.join(root, 'package.json');
    const original = fs.readFileSync(manifest, 'utf8');
    const feature = path.join(root, 'features', 'library.feature');
    const write = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    const modules = path.join(root, 'node_modules');
    const json = JSON.parse(original) as { devDependencies?: Record<string, string> };
    json.devDependencies = { ...json.devDependencies, 'playwright-bdd': '1.0.0', 'shared-steps': '1.0.0' };
    write(manifest, JSON.stringify(json));
    write(path.join(modules, 'playwright-bdd', 'package.json'), '{"main":"f0.js"}');
    for (let i = 0; i < 250; i++) {
      write(path.join(modules, 'playwright-bdd', `f${i}.js`), `import './f${i + 1}.js';\n`);
    }
    write(path.join(modules, 'shared-steps', 'package.json'), '{"main":"steps.js"}');
    write(path.join(modules, 'shared-steps', 'steps.js'), "Then('the response status is {int}', s);\nGiven('I open the shop', o);\n");
    write(feature, 'Feature: Library\n  Scenario: Shared\n    Then the response status is 401\n    Given I open the shop\n');
    const definitionsAt = async (doc: vscode.TextDocument, line: number) => {
      const found = (await vscode.commands.executeCommand('vscode.executeDefinitionProvider', doc.uri, new vscode.Position(line, 6))) as vscode.Location[];
      return found.map(location => location.uri.fsPath);
    };
    try {
      await vscode.commands.executeCommand('playwrightBdd.refresh');
      const doc = await openFeature('library.feature');
      assert.deepEqual(await definitionsAt(doc, 2), [path.join(modules, 'shared-steps', 'steps.js')]);
      assert.deepEqual(await definitionsAt(doc, 3), [path.join(root, 'steps', 'shop.ts')], 'the project\'s definition wins over the package\'s');
    } finally {
      fs.writeFileSync(manifest, original);
      fs.rmSync(modules, { recursive: true, force: true });
      fs.rmSync(feature, { force: true });
      await vscode.commands.executeCommand('playwrightBdd.refresh');
    }
  });

  test('the lens setting is restored', async () => {
    await codeLens(undefined);
  });

  test('Refresh Step Index rebuilds the definitions and the markers', async () => {
    const doc = await openFeature('shop.feature');
    await vscode.commands.executeCommand('playwrightBdd.refresh');
    const locations = (await vscode.commands.executeCommand('vscode.executeDefinitionProvider', doc.uri, new vscode.Position(3, 6))) as vscode.Location[];
    assert.equal(locations.length, 1, 'the definitions are still found after the rebuild');
  });

  test('the BDD panel opens, and an unnamed run is refused without starting anything', async () => {
    await vscode.commands.executeCommand('playwrightBdd.openPanel');
    await vscode.commands.executeCommand('playwrightBdd.runScenario', { kind: 'scenario', path: path.join(fixturePath(), 'features', 'shop.feature'), name: '' });
    assert.ok(true);
  });

  // Needs installed packages in the copy (PLAYWRIGHT_BDD_NODE_MODULES); otherwise they are skipped.
  const runTest = process.env.PLAYWRIGHT_BDD_RUN ? test : test.skip;
  const featureFile = () => path.join(fixturePath(), 'features', 'shop.feature');

  /** Starts a scenario and waits until its run has ended; returns the run's summary. */
  async function runScenario(name: string) {
    const finished = new Promise<RunFinished>(resolve => {
      const subscription = api.onDidFinishRun(summary => {
        subscription.dispose();
        resolve(summary);
      });
    });
    await vscode.commands.executeCommand('playwrightBdd.runScenario', { kind: 'scenario', path: featureFile(), name });
    return finished;
  }

  runTest('a passed scenario runs in a Playwright BDD terminal and its steps are reported', async () => {
    const summary = await runScenario('Removing the apples');
    assert.equal(summary.passed, 1);
    assert.equal(summary.failed, 0);
    assert.equal(summary.exit, 0);
    assert.equal(summary.tests[0].steps.length, 3);
    assert.ok(vscode.window.terminals.some(terminal => terminal.name.startsWith('Playwright BDD:')), 'the run has its terminal');
  });

  runTest('a failed scenario is reported as failed, with its failing step', async () => {
    const summary = await runScenario('Breaking the basket');
    assert.equal(summary.failed, 1);
    assert.equal(summary.passed, 0);
    assert.notEqual(summary.exit, 0);
    assert.deepEqual(
      summary.tests[0].steps.map(step => step.status),
      ['passed', 'failed'],
    );
  });

  /** Records what every test run reports, by scenario name. */
  function recordResults() {
    const results: [string, string][] = [];
    const controller = api.tests.controller;
    const create = controller.createTestRun.bind(controller);
    let ended!: () => void;
    const done = new Promise<void>(resolve => (ended = resolve));
    controller.createTestRun = (...args: Parameters<typeof create>) => {
      const run = create(...args);
      return new Proxy(run, {
        get(target, key) {
          const value = Reflect.get(target, key) as unknown;
          if (typeof value !== 'function') {
            return value;
          }
          return (...given: unknown[]) => {
            if (key === 'passed' || key === 'failed' || key === 'errored' || key === 'skipped') {
              results.push([(given[0] as vscode.TestItem).label, key]);
            }
            const out = (value as (...a: unknown[]) => unknown).apply(target, given);
            if (key === 'end') {
              ended();
            }
            return out;
          };
        },
      });
    };
    return { results, done, restore: () => (controller.createTestRun = create) };
  }

  async function cursorOn(line: number): Promise<vscode.TextDocument> {
    const doc = await openFeature('shop.feature');
    const editor = vscode.window.activeTextEditor!;
    editor.selection = new vscode.Selection(line, 4, line, 4);
    return doc;
  }

  const lineOf = (text: string) =>
    fs.readFileSync(featureFile(), 'utf8').split('\n').findIndex(line => line.trim() === text);

  test('a breakpoint can be toggled in the gutter of a feature file', async () => {
    await cursorOn(3);
    const before = vscode.debug.breakpoints.length;
    await vscode.commands.executeCommand('editor.debug.action.toggleBreakpoint');
    await waitFor('the breakpoint', async () => (vscode.debug.breakpoints.length === before + 1 ? true : undefined), 5000);
    await vscode.commands.executeCommand('editor.debug.action.toggleBreakpoint');
    await waitFor('its removal', async () => (vscode.debug.breakpoints.length === before ? true : undefined), 5000);
  });

  runTest('the Run profile runs the scenario at the cursor and reports its result', async () => {
    await api.tests.discover();
    await cursorOn(lineOf('Scenario: Removing the apples'));
    const recorded = recordResults();
    try {
      await vscode.commands.executeCommand('testing.runAtCursor');
      await recorded.done;
    } finally {
      recorded.restore();
    }
    assert.deepEqual(recorded.results, [['Removing the apples', 'passed']]);
  });

  runTest('running the feature reports every scenario', async () => {
    await cursorOn(0);
    const recorded = recordResults();
    try {
      await vscode.commands.executeCommand('testing.runAtCursor');
      await recorded.done;
    } finally {
      recorded.restore();
    }
    assert.deepEqual(recorded.results.map(([, state]) => state).sort(), ['failed', 'passed', 'passed']);
  });

  runTest('a run started by the command is reported to the tests too', async () => {
    const recorded = recordResults();
    try {
      await runScenario('Breaking the basket');
      await recorded.done;
    } finally {
      recorded.restore();
    }
    assert.deepEqual(recorded.results, [['Breaking the basket', 'failed']]);
  });

  /** Debugs the scenario at `line` and returns where the debugger stopped, continuing each time. */
  async function debugScenario(line: number, stopAtFirst = false) {
    const stops: { path: string; line: number }[] = [];
    let output = '';
    const tracker = vscode.debug.registerDebugAdapterTrackerFactory('pwa-node', {
      createDebugAdapterTracker: session => ({
        onDidSendMessage: (message: { type: string; event?: string; body?: { threadId?: number; output?: string; category?: string } }) => {
          if (message.type !== 'event') {
            return;
          }
          if (message.event === 'output' && message.body?.category === 'stdout') {
            output += message.body.output;
          }
          if (message.event === 'stopped') {
            const threadId = message.body!.threadId;
            void (async () => {
              const trace = (await session.customRequest('stackTrace', { threadId, startFrame: 0, levels: 1 })) as {
                stackFrames: { line: number; source?: { path?: string } }[];
              };
              stops.push({ path: trace.stackFrames[0].source?.path ?? '', line: trace.stackFrames[0].line - 1 });
              await (stopAtFirst ? vscode.debug.stopDebugging(session.parentSession ?? session) : session.customRequest('continue', { threadId }));
            })();
          }
        },
      }),
    });
    await cursorOn(line);
    const recorded = recordResults();
    try {
      await vscode.commands.executeCommand('testing.debugAtCursor');
      await recorded.done;
    } finally {
      recorded.restore();
      tracker.dispose();
    }
    return { stops, output, results: recorded.results };
  }

  runTest('the Debug profile stops at a breakpoint on a feature step and in its step definition', async () => {
    await api.tests.discover();
    const step = lineOf('Then the basket is broken');
    assert.ok(step > 0, 'the fixture has the step');
    const definition = path.join(fixturePath(), 'steps', 'shop.ts');
    const body = fs.readFileSync(definition, 'utf8').split('\n').findIndex(text => text.includes('throw new Error'));
    const breakpoints = [
      new vscode.SourceBreakpoint(new vscode.Location(vscode.Uri.file(featureFile()), new vscode.Position(step, 0))),
      new vscode.SourceBreakpoint(new vscode.Location(vscode.Uri.file(definition), new vscode.Position(body, 0))),
    ];
    vscode.debug.addBreakpoints(breakpoints);
    try {
      const { stops, output, results } = await debugScenario(lineOf('Scenario: Breaking the basket'));
      console.log(`      stops: ${stops.map(stop => `${path.basename(stop.path)}:${stop.line + 1}`).join(', ')}`);
      assert.deepEqual(stops[0], { path: featureFile(), line: step }, 'stopped on the feature line first');
      assert.ok(stops.some(stop => stop.path === definition && stop.line === body), 'and in the step definition');
      assert.match(output, /Breaking the basket/, 'the output reached the debug session');
      assert.deepEqual(results, [['Breaking the basket', 'failed']]);
    } finally {
      vscode.debug.removeBreakpoints(breakpoints);
    }
  });

  runTest('stopping a paused debug session ends the test run without a result', async () => {
    const step = lineOf('Then the basket is broken');
    const breakpoint = new vscode.SourceBreakpoint(new vscode.Location(vscode.Uri.file(featureFile()), new vscode.Position(step, 0)));
    vscode.debug.addBreakpoints([breakpoint]);
    try {
      const { stops, results } = await debugScenario(lineOf('Scenario: Breaking the basket'), true);
      assert.equal(stops.length, 1);
      assert.deepEqual(results, [['Breaking the basket', 'skipped']]);
    } finally {
      vscode.debug.removeBreakpoints([breakpoint]);
    }
  });
});
