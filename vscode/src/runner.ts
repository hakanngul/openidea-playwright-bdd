// Runs a scenario or a feature with Playwright, as the OpenIDEA plugin does: `npx bddgen`, then
// `npx playwright test` with the list and JSON reporters, the step reporter, and `--grep` for the
// scenario or feature. The command arguments come from the engine (`plan` in src/lib.rs). The run
// is written to a terminal that renders colours: passed steps in green, failed ones in red.
// Stopping the terminal, pressing Ctrl+C in it, or closing it ends the run and every process it
// started. Nothing runs in a workspace that is not trusted.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { FORCE_COLOR_ENV, StepColourer, spawnInOwnGroup, stopProcessTree, toTerminalNewlines } from './buildProcess';
import { EngineError, PlaywrightEngine, RunSummary, StepStatus } from './engine';
import { RunRequest } from './language';
import { slashed } from './workspaceIndex';

/** Configuration file names, as src/lib.rs lists them. */
export const CONFIG_NAMES = [
  'playwright.config.ts',
  'playwright.config.js',
  'playwright.config.mjs',
  'playwright.config.cjs',
  'playwright.config.mts',
  'playwright.config.cts',
];

const DIM = '\x1b[2m';
const RESET = '\x1b[0m';
const STEP_REPORTER_FILE = 'step-reporter.js';

/** What the BDD panel receives when a run ends (`run-result` in src/lib.rs). */
export interface RunFinished extends RunSummary {
  exit: number | null;
  scenario: string;
}

/** The nearest Playwright config above the feature file, inside the project (`nearest_playwright_config`). */
export function nearestPlaywrightConfig(root: string, featurePath: string): string | undefined {
  const top = slashed(root).replace(/\/+$/, '');
  let dir = slashed(path.dirname(featurePath));
  while (dir.startsWith(top)) {
    for (const name of CONFIG_NAMES) {
      const candidate = `${dir}/${name}`;
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    if (dir === top) {
      break;
    }
    const parent = slashed(path.dirname(dir));
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  return undefined;
}

/** The terminal a run writes to. Output is coloured per step line and kept as a transcript. */
class RunTerminal implements vscode.Pseudoterminal {
  private readonly writes = new vscode.EventEmitter<string>();
  readonly onDidWrite = this.writes.event;
  private readonly pending: string[] = [];
  private readonly colourer = new StepColourer();
  private opened = false;
  private closed = false;

  constructor(private readonly onStop: () => void) {}

  /** Writes run output: step lines are coloured, line feeds become terminal line endings. */
  write(text: string): void {
    this.emit(this.colourer.push(text));
  }

  /** Writes text that is already formatted (a notice or a header). */
  notice(text: string): void {
    this.emit(toTerminalNewlines(text));
  }

  /** Ends the output, colouring a last line that had no line feed. */
  finish(): void {
    const rest = this.colourer.flush();
    if (rest) {
      this.emit(toTerminalNewlines(rest));
    }
  }

  private emit(text: string): void {
    if (!text || this.closed) {
      return;
    }
    if (this.opened) {
      this.writes.fire(text);
    } else {
      this.pending.push(text);
    }
  }

  open(): void {
    this.opened = true;
    for (const text of this.pending.splice(0)) {
      this.writes.fire(text);
    }
  }

  close(): void {
    this.closed = true;
    this.onStop();
    this.writes.dispose();
  }

  handleInput(data: string): void {
    if (data.includes('\x03')) {
      this.onStop();
    }
  }
}

/**
 * The step colours of the last run, painted on the feature's lines (`decorate` in src/lib.rs):
 * a green background on a passed step and a red one on a failed step, with the status on hover.
 */
export class RunDecorations implements vscode.Disposable {
  private readonly passed = vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: '#5fb86526' });
  private readonly failed = vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: '#e5576533' });
  private readonly byPath = new Map<string, { line: number; status: StepStatus }[]>();

  /** Removes the colours of every feature (before a run paints its own). */
  clear(): void {
    this.byPath.clear();
    for (const editor of vscode.window.visibleTextEditors) {
      this.paint(editor);
    }
  }

  /** Records the statuses of one feature and paints it wherever it is open. */
  set(filePath: string, lines: { line: number; status: StepStatus }[]): void {
    this.byPath.set(filePath, lines.filter(entry => entry.status !== 'skipped'));
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.uri.fsPath === filePath) {
        this.paint(editor);
      }
    }
  }

  paint(editor: vscode.TextEditor): void {
    const lines = this.byPath.get(editor.document.uri.fsPath) ?? [];
    const passed: vscode.DecorationOptions[] = [];
    const failed: vscode.DecorationOptions[] = [];
    for (const entry of lines) {
      if (entry.line >= editor.document.lineCount) {
        continue;
      }
      const width = editor.document.lineAt(entry.line).text.length;
      const option: vscode.DecorationOptions = {
        range: new vscode.Range(entry.line, 0, entry.line, width),
        hoverMessage: `${entry.status} · last run`,
      };
      (entry.status === 'passed' ? passed : failed).push(option);
    }
    editor.setDecorations(this.passed, passed);
    editor.setDecorations(this.failed, failed);
  }

  dispose(): void {
    this.passed.dispose();
    this.failed.dispose();
  }
}

interface ActiveRun {
  id: string;
  label: string;
  stop: () => void;
}

/** Start outcome: `ok`, or the reason the run did not start (shown to the user). */
export type StartOutcome = { ok: true; label: string } | { ok: false; message: string };

export class PlaywrightRunner implements vscode.Disposable {
  private readonly active = new Map<string, ActiveRun>();
  private readonly finished = new vscode.EventEmitter<RunFinished>();
  /** Fires when a run has ended and its report is read (the panel shows it). */
  readonly onDidFinish = this.finished.event;

  constructor(
    private readonly engine: PlaywrightEngine,
    private readonly decorations: RunDecorations,
    private readonly storageDir: () => string,
  ) {}

  /** The scenario or feature of the most recent run that is still running. */
  current(): string | undefined {
    const runs = [...this.active.values()];
    return runs.length > 0 ? runs[runs.length - 1].label : undefined;
  }

  /** Runs a lens, a panel button or a command argument. Failures are shown to the user. */
  async run(request: RunRequest | undefined): Promise<void> {
    if (!request || !request.path) {
      void vscode.window.showWarningMessage('Playwright BDD: choose a feature or a scenario to run.');
      return;
    }
    const outcome = await this.start(request);
    if (!outcome.ok) {
      void vscode.window.showErrorMessage(`Playwright BDD: ${outcome.message}`);
    }
  }

  /** Starts the run in a terminal. Returns at once; the run continues in the terminal. */
  async start(request: RunRequest): Promise<StartOutcome> {
    if (!vscode.workspace.isTrusted) {
      // Not awaited: the panel must get its reply while the notification is open.
      void vscode.window
        .showWarningMessage(
          'Playwright BDD runs Playwright only in a trusted workspace. Trust this folder to run scenarios.',
          'Manage Workspace Trust',
        )
        .then(choice => (choice ? vscode.commands.executeCommand('workbench.trust.manage') : undefined));
      return { ok: false, message: 'running tests needs a trusted workspace.' };
    }
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(request.path));
    if (!folder) {
      return { ok: false, message: 'Open the project with the feature file first.' };
    }
    const root = folder.uri.fsPath;
    const config = nearestPlaywrightConfig(root, request.path);
    const reporterPath = this.writeStepReporter();
    let plan;
    try {
      plan = this.engine.plan(request.kind, request.name, slashed(request.path), config ?? '', slashed(root), reporterPath);
    } catch (error) {
      return { ok: false, message: error instanceof EngineError ? error.message : String(error) };
    }
    if (!config) {
      return { ok: false, message: 'No playwright.config.* above this feature file.' };
    }
    if (this.active.has(plan.id)) {
      return { ok: false, message: 'This Playwright folder is already running. Wait for it to finish.' };
    }
    const reportPath = path.join(this.storageDir(), `${plan.id}.json`);
    try {
      fs.writeFileSync(reportPath, '');
    } catch {
      // A run that crashes must not read the previous report: a missing one reads as empty.
    }
    const cwd = path.dirname(config);
    this.spawnRun({ id: plan.id, label: plan.label, path: request.path, cwd, reportPath, steps: [plan.bddgenArgs, plan.playwrightArgs] });
    return { ok: true, label: plan.label };
  }

  /** Writes the step reporter next to the reports. Returns its path, or null when it cannot be written. */
  private writeStepReporter(): string | null {
    const file = path.join(this.storageDir(), STEP_REPORTER_FILE);
    try {
      fs.writeFileSync(file, this.engine.reporterSource());
      return file;
    } catch {
      return null;
    }
  }

  /** Runs `npx bddgen`, then `npx playwright test`, in one terminal; stops at the first failure. */
  private spawnRun(run: { id: string; label: string; path: string; cwd: string; reportPath: string; steps: string[][] }): void {
    // On Windows npx is a .cmd file, so the command goes through the shell; arguments are quoted for it.
    const windows = process.platform === 'win32';
    const quote = (arg: string) => (windows && /[\s"&|<>^()]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg);
    const commandLine = run.steps.map(args => `npx ${args.map(quote).join(' ')}`).join(' && ');
    let stopping = false;
    let current: ReturnType<typeof spawnInOwnGroup> | undefined;
    const stop = () => {
      if (stopping) {
        return;
      }
      stopping = true;
      pty.notice(`\nPlaywright BDD: stopping the run...\n`);
      if (current) {
        stopProcessTree(current);
      }
    };
    const pty = new RunTerminal(stop);
    const terminal = vscode.window.createTerminal({ name: `Playwright BDD: ${run.label}`, pty });
    terminal.show(true);
    pty.notice(`${DIM}$ ${commandLine}${RESET}\n`);
    this.active.set(run.id, { id: run.id, label: run.label, stop });

    const env: NodeJS.ProcessEnv = { ...process.env, ...FORCE_COLOR_ENV, PLAYWRIGHT_JSON_OUTPUT_NAME: run.reportPath };
    delete env.NO_COLOR;

    const execute = async (): Promise<{ code: number | null; error?: string }> => {
      for (const args of run.steps) {
        if (stopping) {
          return { code: null };
        }
        const outcome = await new Promise<{ code: number | null; error?: string }>(resolve => {
          const child = spawnInOwnGroup('npx', args.map(quote), { cwd: run.cwd, env, shell: windows });
          current = child;
          child.stdout?.on('data', (chunk: Buffer) => pty.write(chunk.toString()));
          child.stderr?.on('data', (chunk: Buffer) => pty.write(chunk.toString()));
          child.on('error', (err: Error) => resolve({ code: null, error: err.message }));
          child.on('close', (code: number | null) => resolve({ code }));
        });
        current = undefined;
        if (outcome.error !== undefined) {
          return outcome;
        }
        if (outcome.code !== 0) {
          return outcome;
        }
      }
      return { code: 0 };
    };

    void execute().then(outcome => {
      pty.finish();
      this.active.delete(run.id);
      if (outcome.error !== undefined) {
        const message = `could not start npx: ${outcome.error}`;
        pty.notice(`\nPlaywright BDD: ${message}\nMake sure Node.js is on the PATH.\n`);
        void vscode.window.showErrorMessage(`Playwright BDD: ${message}`);
      } else if (stopping) {
        pty.notice('Playwright BDD: the run was cancelled.\n');
      } else {
        pty.notice(`\n${DIM}Playwright BDD: exit code ${outcome.code}${RESET}\n`);
      }
      this.finish(run, outcome.code);
    });
  }

  /** Reads the run's report, paints its feature and tells the panel (`run_exited` in src/lib.rs). */
  private finish(run: { path: string; label: string; reportPath: string }, exit: number | null): void {
    let report = '';
    try {
      report = fs.readFileSync(run.reportPath, 'utf8');
    } catch {
      // No report: the run failed before Playwright wrote one.
    }
    const summary = this.engine.results(report);
    this.decorations.clear();
    try {
      const text = fs.readFileSync(run.path, 'utf8');
      this.decorations.set(run.path, this.engine.statuses(text));
    } catch {
      // The feature file is gone; nothing to paint.
    }
    this.finished.fire({ ...summary, exit, scenario: run.label });
  }

  dispose(): void {
    for (const run of [...this.active.values()]) {
      run.stop();
    }
    this.active.clear();
    this.finished.dispose();
  }
}
