// A feature file takes breakpoints on step lines only. `contributes.breakpoints` allows them on every
// line, so the others are removed as they appear: a dot on a Feature or Scenario line covers the run
// icon. Breakpoints in other files are left alone.

import * as vscode from 'vscode';
import { PlaywrightEngine } from './engine';

/** How long to wait after a breakpoint moves, so the text it moved with has arrived. */
const MOVED_DELAY = 500;

export function keepBreakpointsOnSteps(engine: PlaywrightEngine): vscode.Disposable {
  let timer: NodeJS.Timeout | undefined;

  const sweep = async (breakpoints: readonly vscode.Breakpoint[]): Promise<void> => {
    const lines = new Map<string, Set<number> | undefined>();
    const invalid: vscode.Breakpoint[] = [];
    for (const breakpoint of breakpoints) {
      if (!(breakpoint instanceof vscode.SourceBreakpoint) || !breakpoint.location.uri.path.endsWith('.feature')) {
        continue;
      }
      const { uri, range } = breakpoint.location;
      const key = uri.toString();
      if (!lines.has(key)) {
        lines.set(key, await stepLines(engine, uri));
      }
      if (lines.get(key)?.has(range.start.line) === false) {
        invalid.push(breakpoint);
      }
    }
    if (invalid.length > 0) {
      vscode.debug.removeBreakpoints(invalid);
    }
  };

  const listener = vscode.debug.onDidChangeBreakpoints(event => {
    void sweep(event.added);
    if (event.changed.length > 0) {
      clearTimeout(timer);
      timer = setTimeout(() => void sweep(vscode.debug.breakpoints), MOVED_DELAY);
    }
  });
  // Those set before the extension was activated.
  void sweep(vscode.debug.breakpoints);

  return new vscode.Disposable(() => {
    clearTimeout(timer);
    listener.dispose();
  });
}

/** The step lines of a feature, or undefined when it cannot be read (its breakpoints then stay). */
async function stepLines(engine: PlaywrightEngine, uri: vscode.Uri): Promise<Set<number> | undefined> {
  const open = vscode.workspace.textDocuments.find(doc => doc.uri.toString() === uri.toString());
  try {
    const text = open ? open.getText() : new TextDecoder().decode(await vscode.workspace.fs.readFile(uri));
    return new Set(engine.stepLines(text));
  } catch {
    return undefined;
  }
}
