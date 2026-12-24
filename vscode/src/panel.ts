// The BDD panel: the feature tree with each step's matching definitions, a click that opens a
// definition, and the Run buttons. The page is the plugin's own web/index.html (copied to
// dist/panel.html by the build), so the two shows the same rows and buttons. The page talks to
// this host with JSON messages, as in the plugin: tree, refresh, run and open.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { PlaywrightEngine } from './engine';
import { openAt, RunRequest } from './language';
import { newNonce, renderPanelHtml } from './panelHtml';
import { PlaywrightRunner, RunFinished } from './runner';
import { slashed, WorkspaceIndex } from './workspaceIndex';

export const VIEW_ID = 'playwrightBdd.panel';

/** Features read per tree (`MAX_FEATURES` in src/lib.rs). */
const MAX_FEATURES = 200;

export class PlaywrightPanel implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly engine: PlaywrightEngine,
    private readonly index: WorkspaceIndex,
    private readonly runner: PlaywrightRunner,
  ) {
    this.subscriptions.push(
      runner.onDidFinish(finished => this.post({ type: 'run-result', payload: runResultPayload(finished) })),
    );
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'dist')] };
    view.webview.html = this.html(view.webview);
    this.subscriptions.push(view.webview.onDidReceiveMessage((text: unknown) => void this.handle(String(text))));
    view.onDidDispose(() => {
      this.view = undefined;
    });
  }

  /** The page with the theme, the host bridge and a content security policy (see panelHtml.ts). */
  private html(webview: vscode.Webview): string {
    const template = fs.readFileSync(path.join(this.extensionUri.fsPath, 'dist', 'panel.html'), 'utf8');
    return renderPanelHtml(template, webview.cspSource, newNonce());
  }

  /** The panel's tree, read from the active folder (or the first one). */
  async tree(): Promise<string> {
    const folder = this.activeFolder();
    if (!folder) {
      return JSON.stringify({
        type: 'tree',
        payload: { features: [], defs: 0, steps: 0, matched: 0, run: null, message: 'Open a project with .feature files.' },
      });
    }
    try {
      await this.index.ensure(folder);
    } catch (error) {
      return JSON.stringify({
        type: 'tree',
        payload: {
          features: [],
          defs: 0,
          steps: 0,
          matched: 0,
          run: null,
          message: `The project could not be indexed: ${error instanceof Error ? error.message : String(error)}`,
        },
      });
    }
    const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, '**/*.feature'), '**/node_modules/**', MAX_FEATURES);
    const files: { path: string; text: string }[] = [];
    const decoder = new TextDecoder();
    for (const uri of uris.sort((a, b) => (a.fsPath < b.fsPath ? -1 : a.fsPath > b.fsPath ? 1 : 0))) {
      try {
        files.push({ path: slashed(uri.fsPath), text: decoder.decode(await vscode.workspace.fs.readFile(uri)) });
      } catch {
        // An unreadable feature is left out of the tree.
      }
    }
    const reply = this.engine.tree(files, this.runner.current() ?? null);
    return JSON.stringify(reply);
  }

  private activeFolder(): vscode.WorkspaceFolder | undefined {
    const editor = vscode.window.activeTextEditor;
    const fromEditor = editor ? vscode.workspace.getWorkspaceFolder(editor.document.uri) : undefined;
    return fromEditor ?? vscode.workspace.workspaceFolders?.[0];
  }

  /** Answers one message from the page. */
  private async handle(text: string): Promise<void> {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    switch (message.type) {
      case 'tree':
      case 'refresh': {
        if (message.type === 'refresh') {
          this.index.markDirty();
        }
        this.postRaw(await this.tree());
        return;
      }
      case 'run': {
        const request: RunRequest = {
          kind: typeof message.feature === 'string' ? 'feature' : 'scenario',
          path: String(message.path ?? ''),
          name: String(message.feature ?? message.scenario ?? ''),
        };
        const outcome = await this.runner.start(request);
        this.post(
          outcome.ok
            ? { type: 'run-started', payload: { scenario: outcome.label } }
            : { type: 'error', payload: { message: outcome.message } },
        );
        return;
      }
      case 'open': {
        const filePath = String(message.path ?? '');
        const line = typeof message.line === 'number' ? Math.max(1, message.line) : 1;
        if (filePath) {
          await openAt(filePath, line - 1, 0);
        }
        return;
      }
      default:
        return;
    }
  }

  /** Posts a typed message to the page. */
  private post(message: { type: string; payload: unknown }): void {
    this.postRaw(JSON.stringify(message));
  }

  /** Posts a message that is already JSON text. */
  private postRaw(text: string): void {
    if (this.view) {
      void this.view.webview.postMessage(text);
    }
  }

  dispose(): void {
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
  }
}

function runResultPayload(finished: RunFinished) {
  return {
    exit: finished.exit,
    passed: finished.passed,
    failed: finished.failed,
    scenario: finished.scenario,
    error: finished.error,
    tests: finished.tests,
  };
}
