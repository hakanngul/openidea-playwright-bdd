// Features and scenarios as tests of VS Code's Testing API. A test with a range gets the run icon in
// the editor's gutter (with Run and Debug in its context menu), its result there, and a row in the
// Test Explorer. Runs started elsewhere (a lens, the panel) report their results here too.

import * as path from 'path';
import * as vscode from 'vscode';
import { PlaywrightEngine } from './engine';
import { RunRequest } from './language';
import { nearestPlaywrightConfig, PlaywrightRunner, RunDone, StartedRun } from './runner';
import { isScenario, reportedTests } from './testReport';

const FEATURES = '**/*.feature';
const EXCLUDE = '**/node_modules/**';

export class PlaywrightTests implements vscode.Disposable {
  readonly controller = vscode.tests.createTestController('playwrightBdd', 'Playwright BDD');
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor(
    private readonly engine: PlaywrightEngine,
    private readonly runner: PlaywrightRunner,
  ) {
    const features = vscode.workspace.createFileSystemWatcher(FEATURES);
    const configs = vscode.workspace.createFileSystemWatcher('**/playwright.config.{ts,js,mjs,cjs,mts,cts}');
    this.subscriptions.push(
      this.controller,
      features,
      configs,
      features.onDidCreate(uri => void this.load(uri)),
      features.onDidChange(uri => void this.load(uri)),
      features.onDidDelete(uri => this.controller.items.delete(uri.toString())),
      configs.onDidCreate(() => void this.discover()),
      configs.onDidDelete(() => void this.discover()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.discover()),
      vscode.workspace.onDidOpenTextDocument(doc => this.documentChanged(doc)),
      vscode.workspace.onDidChangeTextDocument(event => this.documentChanged(event.document)),
      runner.onDidStart(run => void this.follow(run)),
      this.controller.createRunProfile('Run', vscode.TestRunProfileKind.Run, (request, token) => this.run(request, token, false), true),
      this.controller.createRunProfile('Debug', vscode.TestRunProfileKind.Debug, (request, token) => this.run(request, token, true), true),
    );
    this.controller.refreshHandler = () => this.discover();
    void this.discover();
  }

  /** Finds every feature file that has a Playwright config above it. */
  async discover(): Promise<void> {
    const uris = await vscode.workspace.findFiles(FEATURES, EXCLUDE);
    const found = new Set(uris.map(uri => uri.toString()));
    this.controller.items.forEach(item => {
      if (!found.has(item.id)) {
        this.controller.items.delete(item.id);
      }
    });
    await Promise.all(uris.map(uri => this.load(uri)));
  }

  private documentChanged(doc: vscode.TextDocument): void {
    if (doc.uri.scheme === 'file' && doc.fileName.endsWith('.feature')) {
      this.update(doc.uri, doc.getText());
    }
  }

  private async load(uri: vscode.Uri): Promise<void> {
    const open = vscode.workspace.textDocuments.find(doc => doc.uri.toString() === uri.toString());
    try {
      this.update(uri, open ? open.getText() : new TextDecoder().decode(await vscode.workspace.fs.readFile(uri)));
    } catch {
      this.controller.items.delete(uri.toString());
    }
  }

  /** Rebuilds the test of one feature file: the feature, with its scenarios below. */
  private update(uri: vscode.Uri, text: string): void {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    const id = uri.toString();
    if (!folder || uri.fsPath.includes(`${path.sep}node_modules${path.sep}`) || !nearestPlaywrightConfig(folder.uri.fsPath, uri.fsPath)) {
      this.controller.items.delete(id);
      return;
    }
    const lenses = this.engine.lenses(uri.fsPath, text);
    const feature = lenses.find(lens => lens.kind === 'feature');
    const file = this.controller.items.get(id) ?? this.controller.createTestItem(id, '', uri);
    file.label = feature?.name || path.basename(uri.fsPath);
    file.description = vscode.workspace.asRelativePath(uri);
    file.range = feature && new vscode.Range(feature.line, 0, feature.line, 0);
    const seen = new Map<string, number>();
    const children: vscode.TestItem[] = [];
    for (const lens of lenses) {
      if (lens.kind !== 'scenario' || !lens.name) {
        continue;
      }
      // Ids come from the names, so a result stays with its scenario when lines are added above it.
      const count = seen.get(lens.name) ?? 0;
      seen.set(lens.name, count + 1);
      const childId = `${id}::${lens.name}::${count}`;
      const child = file.children.get(childId) ?? this.controller.createTestItem(childId, lens.name, uri);
      child.range = new vscode.Range(lens.line, 0, lens.line, 0);
      child.sortText = String(lens.line).padStart(6, '0');
      children.push(child);
    }
    file.children.replace(children);
    this.controller.items.add(file);
  }

  /** The run handler of both profiles: one Playwright run per feature file, one after another. */
  private async run(request: vscode.TestRunRequest, token: vscode.CancellationToken, debug: boolean): Promise<void> {
    const run = this.controller.createTestRun(request);
    const excluded = new Set((request.exclude ?? []).map(item => item.id));
    const chosen = new Map<vscode.TestItem, Set<vscode.TestItem>>();
    const include = (item: vscode.TestItem) => {
      const file = item.parent ?? item;
      const scenarios = chosen.get(file) ?? new Set<vscode.TestItem>();
      chosen.set(file, scenarios);
      const found: vscode.TestItem[] = [];
      if (item.parent) {
        found.push(item);
      } else {
        item.children.forEach(child => found.push(child));
      }
      found.filter(child => !excluded.has(child.id)).forEach(child => scenarios.add(child));
    };
    if (request.include) {
      request.include.forEach(include);
    } else {
      this.controller.items.forEach(include);
    }
    chosen.forEach(scenarios => scenarios.forEach(item => run.enqueued(item)));

    let first = true;
    for (const [file, scenarios] of chosen) {
      if (token.isCancellationRequested || excluded.has(file.id)) {
        break;
      }
      const items = [...scenarios];
      const whole = items.length === file.children.size;
      if (!file.uri || (items.length === 0 && !whole)) {
        continue;
      }
      const target: RunRequest = whole
        ? { kind: 'feature', path: file.uri.fsPath, name: file.label }
        : { kind: 'scenario', path: file.uri.fsPath, name: items[0].label };
      const reported = whole && items.length === 0 ? [file] : items;
      reported.forEach(item => run.started(item));
      const outcome = await this.runner.start(target, {
        debug,
        names: whole ? undefined : items.slice(1).map(item => item.label),
        onOutput: text => run.appendOutput(toCrlf(text)),
        keepColours: !first,
        fromTests: true,
      });
      first = false;
      if (!outcome.ok) {
        reported.forEach(item => run.errored(item, new vscode.TestMessage(outcome.message)));
        continue;
      }
      const cancel = token.onCancellationRequested(() => outcome.run.stop());
      if (token.isCancellationRequested) {
        outcome.run.stop();
      }
      this.report(run, file.uri, reported, await outcome.run.done);
      cancel.dispose();
    }
    run.end();
  }

  /** Reports a run that a lens, the panel or a command started. */
  private async follow(started: StartedRun): Promise<void> {
    const { request } = started;
    const uri = vscode.Uri.file(request.path);
    if (!this.controller.items.get(uri.toString())) {
      await this.load(uri);
    }
    const file = this.controller.items.get(uri.toString());
    if (!file) {
      return;
    }
    const items: vscode.TestItem[] = [];
    file.children.forEach(child => {
      if (request.kind === 'feature' || child.label === request.name.trim()) {
        items.push(child);
      }
    });
    if (items.length === 0) {
      return;
    }
    const run = this.controller.createTestRun(new vscode.TestRunRequest(items), undefined, false);
    started.onOutput(text => run.appendOutput(toCrlf(text)));
    const cancel = run.token.onCancellationRequested(() => started.stop());
    items.forEach(item => run.started(item));
    this.report(run, uri, items, await started.done);
    cancel.dispose();
    run.end();
  }

  private report(run: vscode.TestRun, uri: vscode.Uri, items: vscode.TestItem[], done: RunDone): void {
    const tests = reportedTests(done.report);
    const feature = path.basename(uri.fsPath);
    const failure = done.error ?? done.summary.error;
    for (const item of items) {
      const found = item.parent ? tests.filter(test => isScenario(test, feature, item.label)) : [];
      const failed = found.filter(test => test.status === 'failed');
      const duration = found.reduce((total, test) => total + test.duration, 0);
      if (failed.length > 0) {
        const messages = failed.map(test => {
          const message = new vscode.TestMessage(test.message ?? 'The scenario failed.');
          if (item.range) {
            message.location = new vscode.Location(uri, item.range);
          }
          return message;
        });
        run.failed(item, messages, duration);
      } else if (found.some(test => test.status === 'passed')) {
        run.passed(item, duration);
      } else if (!done.cancelled && (failure || (tests.length === 0 && done.summary.exit !== 0))) {
        run.errored(item, new vscode.TestMessage(failure ?? 'Playwright ran no test; see the run terminal (bddgen may have failed).'));
      } else {
        run.skipped(item);
      }
    }
  }

  dispose(): void {
    this.subscriptions.forEach(subscription => subscription.dispose());
  }
}

/** Test output is written to a terminal view, which needs CR LF. */
function toCrlf(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}
