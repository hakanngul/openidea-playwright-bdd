// Editor features for feature files: go to definition from a step, the step line markers, the
// optional Run lenses and the Gherkin formatter. Each provider asks the engine (the plugin's own logic) and maps
// its result to VS Code types.

import * as vscode from 'vscode';
import { PlaywrightEngine } from './engine';
import { WorkspaceIndex } from './workspaceIndex';

export const GHERKIN = 'gherkin';
/**
 * Where the navigation and lens providers apply: the gherkin language, and any `.feature` file
 * whatever its language id (the Cucumber extension's `cucumber` language, or a files.associations
 * entry). One selector with both filters registers each provider once, so a gherkin file gets one
 * set of results.
 */
export const FEATURE_FILES: vscode.DocumentSelector = [{ language: GHERKIN }, { pattern: '**/*.feature' }];
export const RUN_FEATURE = 'playwrightBdd.runFeature';
export const RUN_SCENARIO = 'playwrightBdd.runScenario';
export const OPEN_LOCATION = 'playwrightBdd.openLocation';
export const FORMAT_SETTING = 'formatOnSave';
export const LENS_SETTING = 'codeLens';

/** The plugin's formatter is on unless its setting is turned off. */
export function formatOnSaveEnabled(): boolean {
  return vscode.workspace.getConfiguration('playwrightBdd').get<boolean>(FORMAT_SETTING, true);
}

export function isFeature(doc: vscode.TextDocument): boolean {
  return doc.languageId === GHERKIN || doc.fileName.endsWith('.feature');
}

/** The argument of a Run lens, a panel button or a command: which feature, and which scenario. */
export interface RunRequest {
  kind: 'feature' | 'scenario';
  path: string;
  name: string;
}

/** Opens a file with the cursor on a line (0-based) and column, revealed in the editor. */
export async function openAt(filePath: string, line: number, column = 0): Promise<void> {
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
  const editor = await vscode.window.showTextDocument(doc, { preview: true });
  const target = Math.min(Math.max(0, line), doc.lineCount - 1);
  const pos = new vscode.Position(target, Math.min(Math.max(0, column), doc.lineAt(target).text.length));
  editor.selection = new vscode.Selection(pos, pos);
  editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

/** The folder of a feature file, or undefined when no workspace folder holds it. */
function folderOf(uri: vscode.Uri): vscode.WorkspaceFolder | undefined {
  return vscode.workspace.getWorkspaceFolder(uri);
}

export class StepDefinitionProvider implements vscode.DefinitionProvider {
  constructor(
    private readonly engine: PlaywrightEngine,
    private readonly index: WorkspaceIndex,
  ) {}

  async provideDefinition(doc: vscode.TextDocument, pos: vscode.Position): Promise<vscode.Location[]> {
    if (!isFeature(doc)) {
      return [];
    }
    const folder = folderOf(doc.uri);
    if (!folder) {
      return [];
    }
    try {
      await this.index.ensure(folder);
    } catch {
      return [];
    }
    return this.engine
      .definitions(doc.getText(), pos.line)
      .map(def => new vscode.Location(vscode.Uri.file(def.path), new vscode.Position(def.line, def.column)));
  }
}

/** The text Run lenses, off unless the `playwrightBdd.codeLens` setting turns them on. */
export class RunLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly changes = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changes.event;
  private readonly watch = vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration(`playwrightBdd.${LENS_SETTING}`)) {
      this.changes.fire();
    }
  });

  constructor(private readonly engine: PlaywrightEngine) {}

  provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
    if (!isFeature(doc) || !vscode.workspace.getConfiguration('playwrightBdd', doc.uri).get<boolean>(LENS_SETTING, false)) {
      return [];
    }
    return this.engine.lenses(doc.uri.fsPath, doc.getText()).map(lens => {
      const request: RunRequest = {
        kind: lens.kind,
        path: doc.uri.fsPath,
        name: lens.name,
      };
      const range = new vscode.Range(lens.line, 0, lens.line, 0);
      return lens.kind === 'feature'
        ? new vscode.CodeLens(range, { title: '▶ Run Feature', command: RUN_FEATURE, arguments: [request] })
        : new vscode.CodeLens(range, { title: '▶ Run', command: RUN_SCENARIO, arguments: [request] });
    });
  }

  dispose(): void {
    this.watch.dispose();
    this.changes.dispose();
  }
}

/**
 * The formatter for `.feature` files. It returns no change when the `playwrightBdd.formatOnSave`
 * setting is off, so Format Document leaves Gherkin unchanged then.
 */
export class GherkinFormatter implements vscode.DocumentFormattingEditProvider {
  constructor(private readonly engine: PlaywrightEngine) {}

  provideDocumentFormattingEdits(doc: vscode.TextDocument, options: vscode.FormattingOptions): vscode.TextEdit[] {
    if (!isFeature(doc) || !formatOnSaveEnabled()) {
      return [];
    }
    const text = doc.getText();
    const formatted = this.engine.format(text, options.tabSize, options.insertSpaces);
    if (formatted === text) {
      return [];
    }
    const last = doc.lineAt(Math.max(0, doc.lineCount - 1));
    return [vscode.TextEdit.replace(new vscode.Range(0, 0, last.lineNumber, last.text.length), formatted)];
  }
}

/**
 * The gutter markers on the steps of an open feature file (`line_markers` in src/lib.rs): a
 * navigation icon on each step that has a definition. Its hover links to that definition.
 */
export class StepMarkers implements vscode.Disposable {
  private readonly marker: vscode.TextEditorDecorationType;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly engine: PlaywrightEngine,
    private readonly index: WorkspaceIndex,
    icon: vscode.Uri,
  ) {
    this.marker = vscode.window.createTextEditorDecorationType({ gutterIconPath: icon, gutterIconSize: 'contain' });
  }

  /** Redraws the markers of one editor, after the index is ready. */
  async refresh(editor: vscode.TextEditor | undefined): Promise<void> {
    if (!editor || !isFeature(editor.document)) {
      return;
    }
    const doc = editor.document;
    const folder = folderOf(doc.uri);
    if (folder) {
      try {
        await this.index.ensure(folder);
      } catch {
        // The markers stay empty until the index can be read.
      }
    }
    const options: vscode.DecorationOptions[] = this.engine.markers(doc.uri.fsPath, doc.getText()).map(found => {
      const link = `command:${OPEN_LOCATION}?${encodeURIComponent(JSON.stringify([found.path, found.targetLine, found.column]))}`;
      const hover = new vscode.MarkdownString(`[Go to step definition](${link})`);
      hover.isTrusted = { enabledCommands: [OPEN_LOCATION] };
      return { range: new vscode.Range(found.line, 0, found.line, 0), hoverMessage: hover };
    });
    editor.setDecorations(this.marker, options);
  }

  /** Redraws the markers of every visible feature file. */
  refreshVisible(): Promise<void[]> {
    return Promise.all(vscode.window.visibleTextEditors.map(editor => this.refresh(editor)));
  }

  /** Redraws after an edit, shortly after the last keystroke. */
  schedule(delayMs = 300): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.refreshVisible();
    }, delayMs);
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.marker.dispose();
  }
}
