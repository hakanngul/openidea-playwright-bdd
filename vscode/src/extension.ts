// Playwright BDD for VS Code: from a Gherkin step to its Given/When/Then definition in a TypeScript
// project, the step markers, the run icons (Testing API), the BDD panel, and running or debugging a scenario or
// feature. The
// parsing, matching, formatting and report logic is the plugin's Rust code, compiled to WebAssembly
// (engine/) and shared with the OpenIDEA plugin.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { keepBreakpointsOnSteps } from './breakpoints';
import { PlaywrightDebugger } from './debug';
import { PlaywrightEngine } from './engine';
import {
  FEATURE_FILES,
  GHERKIN,
  GherkinFormatter,
  isFeature,
  OPEN_LOCATION,
  openAt,
  RUN_FEATURE,
  RUN_SCENARIO,
  RunLensProvider,
  RunRequest,
  StepDefinitionProvider,
  StepMarkers,
} from './language';
import { PlaywrightPanel, VIEW_ID } from './panel';
import { PlaywrightRunner, RunDecorations, RunFinished } from './runner';
import { PlaywrightTests } from './testing';
import { WorkspaceIndex } from './workspaceIndex';

const COMMANDS = {
  openPanel: 'playwrightBdd.openPanel',
  refresh: 'playwrightBdd.refresh',
} as const;

/** The extension's API, for tests: the event a run fires when it has ended and its report is read. */
export interface PlaywrightBddApi {
  readonly onDidFinishRun: vscode.Event<RunFinished>;
  /** The test controller, and a way to wait for the first discovery of the feature files. */
  readonly tests: PlaywrightTests;
}

export function activate(context: vscode.ExtensionContext): PlaywrightBddApi {
  const engine = PlaywrightEngine.load(path.join(context.extensionPath, 'dist', 'engine.wasm'));
  const index = new WorkspaceIndex(engine);
  const decorations = new RunDecorations();
  const storageDir = (): string => {
    const dir = context.globalStorageUri.fsPath;
    // The reports and the step reporter live here; the folder is created on first use.
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const debuggers = new PlaywrightDebugger();
  const runner = new PlaywrightRunner(engine, decorations, storageDir, debuggers);
  const tests = new PlaywrightTests(engine, runner);
  const lenses = new RunLensProvider(engine);
  const markers = new StepMarkers(engine, index, vscode.Uri.joinPath(context.extensionUri, 'media', 'step.svg'));
  const panel = new PlaywrightPanel(context.extensionUri, engine, index, runner);

  context.subscriptions.push(
    index,
    decorations,
    runner,
    markers,
    panel,
    debuggers,
    tests,
    lenses,
    keepBreakpointsOnSteps(engine),
    vscode.languages.registerDefinitionProvider(FEATURE_FILES, new StepDefinitionProvider(engine, index)),
    vscode.languages.registerCodeLensProvider(FEATURE_FILES, lenses),
    // The formatter stays with the gherkin language: a file under another language id keeps that
    // language's own formatter (the Cucumber extension's, when it is the chosen one).
    vscode.languages.registerDocumentFormattingEditProvider(GHERKIN, new GherkinFormatter(engine)),
    vscode.window.registerWebviewViewProvider(VIEW_ID, panel, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.onDidChangeActiveTextEditor(() => markers.schedule(0)),
    vscode.window.onDidChangeVisibleTextEditors(editors => {
      for (const editor of editors) {
        decorations.paint(editor);
      }
      markers.schedule(0);
    }),
    vscode.workspace.onDidChangeTextDocument(event => {
      if (isFeature(event.document)) {
        markers.schedule();
      }
    }),
    index.onDidGoStale(() => markers.schedule()),
    index.onDidBuild(() => void markers.refreshVisible()),
    vscode.commands.registerCommand(COMMANDS.openPanel, () => vscode.commands.executeCommand(`${VIEW_ID}.focus`)),
    vscode.commands.registerCommand(COMMANDS.refresh, () => refreshIndex(index, markers)),
    vscode.commands.registerCommand(RUN_SCENARIO, (request?: RunRequest) => runner.run(request && { ...request, kind: 'scenario' })),
    vscode.commands.registerCommand(RUN_FEATURE, (request?: RunRequest) => runner.run(request && { ...request, kind: 'feature' })),
    vscode.commands.registerCommand(OPEN_LOCATION, (filePath: string, line: number, column: number) =>
      openAt(filePath, line, column),
    ),
  );

  // The first scan runs in the background; the markers fill in when it finishes.
  void markers.refreshVisible();
  return { onDidFinishRun: runner.onDidFinish, tests };
}

/** Rebuilds the step index (the Refresh command) and tells the user, as the plugin does. */
async function refreshIndex(index: WorkspaceIndex, markers: StepMarkers): Promise<void> {
  index.markDirty();
  const folder = vscode.window.activeTextEditor
    ? vscode.workspace.getWorkspaceFolder(vscode.window.activeTextEditor.document.uri)
    : vscode.workspace.workspaceFolders?.[0];
  try {
    if (folder) {
      await index.ensure(folder);
    }
    await markers.refreshVisible();
    void vscode.window.showInformationMessage('Playwright BDD: step index refreshed.');
  } catch (error) {
    void vscode.window.showErrorMessage(`Playwright BDD: the step index could not be refreshed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function deactivate(): void {
  // Everything is registered in context.subscriptions and disposed by VS Code.
}
