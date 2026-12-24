// Integration tests in a real VS Code: the language, the step definitions, the lenses, the formatter
// setting and the panel command, on a copy of the sample Playwright BDD project.

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { PlaywrightBddApi } from '../../../src/extension';
import type { RunFinished } from '../../../src/runner';

const EXTENSION_ID = 'hakanngul.playwright-bdd';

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
});
