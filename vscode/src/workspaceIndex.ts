// The step-definition index of one workspace folder (`Main::definitions` in src/lib.rs). Project
// files are read with the VS Code file API; the matching is the engine's. When the project has no
// definitions of its own, the step definitions of installed packages are read from their
// package.json entry points and relative imports, as src/packages.rs does.

import * as path from 'path';
import * as vscode from 'vscode';
import { PlaywrightEngine } from './engine';

/** Limits from src/lib.rs and src/packages.rs. */
const MAX_TS_FILES = 4000;
const MAX_PACKAGES = 40;
const MAX_PACKAGE_FILES = 200;

const decoder = new TextDecoder();

async function readText(uri: vscode.Uri): Promise<string | undefined> {
  try {
    return decoder.decode(await vscode.workspace.fs.readFile(uri));
  } catch {
    return undefined;
  }
}

/** Forward-slash path, as the engine and the plugin see paths. */
export function slashed(fsPath: string): string {
  return fsPath.replace(/\\/g, '/');
}

export class WorkspaceIndex implements vscode.Disposable {
  private readonly built = new vscode.EventEmitter<string>();
  /** Fires with the folder path after its definitions were rebuilt. */
  readonly onDidBuild = this.built.event;
  private readonly stale = new vscode.EventEmitter<void>();
  /** Fires when a file the index reads has changed, so the markers can be redrawn. */
  readonly onDidGoStale = this.stale.event;
  private indexedRoot: string | undefined;
  private dirty = true;
  private queue: Promise<void> = Promise.resolve();
  private readonly watchers: vscode.Disposable[];

  constructor(private readonly engine: PlaywrightEngine) {
    const changed = () => this.markDirty();
    const ts = vscode.workspace.createFileSystemWatcher('**/*.{ts,js}');
    const manifests = vscode.workspace.createFileSystemWatcher('**/package.json');
    this.watchers = [
      ts,
      manifests,
      ts.onDidCreate(changed),
      ts.onDidChange(changed),
      ts.onDidDelete(changed),
      manifests.onDidCreate(changed),
      manifests.onDidChange(changed),
      manifests.onDidDelete(changed),
    ];
  }

  /** The next request rebuilds the definitions (a file the index reads has changed). */
  markDirty(): void {
    this.dirty = true;
    this.stale.fire();
  }

  /** Makes sure the definitions belong to `folder`, rebuilding them when needed. */
  ensure(folder: vscode.WorkspaceFolder): Promise<void> {
    const root = slashed(folder.uri.fsPath);
    const next = this.queue.then(async () => {
      if (this.indexedRoot === root && !this.dirty) {
        return;
      }
      this.dirty = false;
      await this.build(folder, root);
      this.indexedRoot = root;
      this.built.fire(root);
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async build(folder: vscode.WorkspaceFolder, root: string): Promise<void> {
    this.engine.reset();
    const pattern = new vscode.RelativePattern(folder, '**/*.{ts,js}');
    const uris = await vscode.workspace.findFiles(pattern, '**/node_modules/**', MAX_TS_FILES);
    const files = uris
      .map(uri => ({ uri, rel: slashed(path.relative(folder.uri.fsPath, uri.fsPath)) }))
      .filter(({ rel }) => !rel.includes('/dist/') && !rel.endsWith('.d.ts') && !rel.startsWith('dist/'))
      .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
    let count = 0;
    for (const { uri } of files) {
      const text = await readText(uri);
      if (text !== undefined) {
        count += this.engine.scan(slashed(uri.fsPath), text);
      }
    }
    if (count === 0) {
      await this.scanPackages(root);
    }
  }

  /** Step definitions of installed packages (`package_definitions` in src/packages.rs). */
  private async scanPackages(root: string): Promise<void> {
    const manifest = await readText(vscode.Uri.file(`${root}/package.json`));
    if (manifest === undefined) {
      return;
    }
    const seen = new Set<string>();
    for (const name of this.engine.dependencies(manifest).slice(0, MAX_PACKAGES)) {
      const dir = `${root}/node_modules/${name}`;
      const meta = await readText(vscode.Uri.file(`${dir}/package.json`));
      if (meta === undefined) {
        continue;
      }
      const queue = this.engine.entryFiles(meta, dir);
      while (queue.length > 0) {
        const file = queue.pop() as string;
        if (seen.size >= MAX_PACKAGE_FILES || seen.has(file)) {
          continue;
        }
        seen.add(file);
        const text = await readText(vscode.Uri.file(file));
        if (text === undefined) {
          continue;
        }
        this.engine.scan(file, text);
        for (const spec of this.engine.imports(text)) {
          for (const candidate of this.engine.resolve(file, spec)) {
            if (!seen.has(candidate)) {
              queue.push(candidate);
            }
          }
        }
      }
    }
  }

  dispose(): void {
    for (const watcher of this.watchers) {
      watcher.dispose();
    }
    this.built.dispose();
    this.stale.dispose();
  }
}
