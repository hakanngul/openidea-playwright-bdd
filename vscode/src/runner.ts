// Runs a scenario or a feature with Playwright, as the OpenIDEA plugin does: `npx bddgen`, then
// `npx playwright test` with the list and JSON reporters, the step reporter, and `--grep` for the
// scenario or feature. The command arguments come from the engine (`plan` in src/lib.rs). The run
// is written to a terminal that renders colours: passed steps in green, failed ones in red.
// Stopping the terminal, pressing Ctrl+C in it, or closing it ends the run and every process it
// started. A debug run starts Playwright under the JavaScript debugger instead (debug.ts).
// Nothing runs in a workspace that is not trusted.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { FORCE_COLOR_ENV, StepColourer, spawnInOwnGroup, stopProcessTree, toTerminalNewlines } from './buildProcess';
import { PlaywrightDebugger } from './debug';
import { EngineError, PlaywrightEngine, RunPlan, RunSummary, StepStatus } from './engine';
import { addSourceMaps } from './featureMap';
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

/** How a run ended. */
export interface RunDone {
  summary: RunFinished;
  /** The JSON report; empty when Playwright wrote none. */
  report: string;
  cancelled: boolean;
  /** Why npx or the debugger could not start. */
  error?: string;
}

export interface RunOptions {
  debug?: boolean;
  /** Further scenarios of the same feature, run together with the requested one. */
  names?: string[];
  onOutput?: (text: string) => void;
  /** Keeps the step colours of other features (a later run of the same batch). */
  keepColours?: boolean;
  /** Started by the test controller, which reports it itself. */
  fromTests?: boolean;
}

/** A run that has started, as the test controller follows it. */
export interface StartedRun {
  request: RunRequest;
  done: Promise<RunDone>;
  stop(): void;
  onOutput(listener: (text: string) => void): void;
}

/** Start outcome: the run, or the reason it did not start (shown to the user). */
export type StartOutcome = { ok: true; label: string; run: StartedRun } | { ok: false; message: string };

export class PlaywrightRunner implements vscode.Disposable {
  private readonly active = new Map<string, ActiveRun>();
  private readonly finished = new vscode.EventEmitter<RunFinished>();
  /** Fires when a run has ended and its report is read (the panel shows it). */
  readonly onDidFinish = this.finished.event;
  private readonly started = new vscode.EventEmitter<StartedRun>();
  /** Fires for a run the test controller did not start (a lens, the panel or a command). */
  readonly onDidStart = this.started.event;

  constructor(
    private readonly engine: PlaywrightEngine,
    private readonly decorations: RunDecorations,
    private readonly storageDir: () => string,
    private readonly debuggers: PlaywrightDebugger,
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
  async start(request: RunRequest, options: RunOptions = {}): Promise<StartOutcome> {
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
    let plan: RunPlan;
    try {
      const planFor = (name: string) =>
        this.engine.plan(request.kind, name, slashed(request.path), config ?? '', slashed(root), reporterPath);
      plan = planFor(request.name);
      if (options.names?.length) {
        const grep = [plan.grep, ...options.names.map(name => planFor(name).grep)].join('|');
        plan.playwrightArgs[plan.playwrightArgs.indexOf('--grep') + 1] = grep;
        plan.label = `${1 + options.names.length} scenarios`;
      }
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
    const run = this.spawnRun({ id: plan.id, label: plan.label, request, folder, cwd, reportPath, plan, options });
    if (!options.fromTests) {
      this.started.fire(run);
    }
    return { ok: true, label: plan.label, run };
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
  private spawnRun(run: {
    id: string;
    label: string;
    request: RunRequest;
    folder: vscode.WorkspaceFolder;
    cwd: string;
    reportPath: string;
    plan: RunPlan;
    options: RunOptions;
  }): StartedRun {
    // On Windows npx is a .cmd file, so the command goes through the shell; arguments are quoted for it.
    const windows = process.platform === 'win32';
    const quote = (arg: string) => (windows && /[\s"&|<>^()]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg);
    const { debug, onOutput } = run.options;
    // A paused test must not run into its timeout, and one worker keeps the stops in order.
    const testArgs = debug ? [...run.plan.playwrightArgs, '--workers=1', '--timeout=0', '--retries=0'] : run.plan.playwrightArgs;
    const commandLine = [run.plan.bddgenArgs, testArgs].map(args => `npx ${args.map(quote).join(' ')}`).join(' && ');
    let stopping = false;
    let stopCurrent: (() => void) | undefined;
    const stop = () => {
      if (stopping) {
        return;
      }
      stopping = true;
      pty.notice(`\nPlaywright BDD: stopping the run...\n`);
      stopCurrent?.();
    };
    const listeners = onOutput ? [onOutput] : [];
    const output = (text: string) => {
      pty.write(text);
      listeners.forEach(listener => listener(text));
    };
    const pty = new RunTerminal(stop);
    const terminal = vscode.window.createTerminal({ name: `Playwright BDD: ${run.label}`, pty });
    terminal.show(true);
    pty.notice(`${DIM}$ ${commandLine}${RESET}\n`);
    this.active.set(run.id, { id: run.id, label: run.label, stop });

    const extra = { ...FORCE_COLOR_ENV, PLAYWRIGHT_JSON_OUTPUT_NAME: run.reportPath };
    const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
    delete env.NO_COLOR;

    type Exit = { code: number | null; error?: string };
    const spawn = (args: string[]) =>
      new Promise<Exit>(resolve => {
        const child = spawnInOwnGroup('npx', args.map(quote), { cwd: run.cwd, env, shell: windows });
        stopCurrent = () => stopProcessTree(child);
        child.stdout?.on('data', (chunk: Buffer) => output(chunk.toString()));
        child.stderr?.on('data', (chunk: Buffer) => output(chunk.toString()));
        child.on('error', (err: Error) => resolve({ code: null, error: err.message }));
        child.on('close', (code: number | null) => resolve({ code }));
      });

    const underDebugger = async (): Promise<Exit> => {
      try {
        for (const file of addSourceMaps(run.cwd)) {
          pty.notice(`Playwright BDD: no line table in ${file}; set \`sourceMaps: true\` for breakpoints in its feature.\n`);
        }
      } catch (error) {
        pty.notice(`Playwright BDD: feature breakpoints may not be hit: ${String(error)}\n`);
      }
      const session = this.debuggers.launch({
        folder: run.folder,
        cwd: run.cwd,
        args: testArgs,
        env: { ...extra, NO_COLOR: null },
        name: `Playwright BDD: ${run.label}`,
        onOutput: output,
      });
      stopCurrent = () => session.stop();
      // The debugger does not report an exit code; the report tells whether the run passed.
      const { error } = await session.done;
      return { code: null, error };
    };

    const execute = async (): Promise<Exit> => {
      const generated = await spawn(run.plan.bddgenArgs);
      if (stopping || generated.error !== undefined || generated.code !== 0) {
        return generated;
      }
      return debug ? underDebugger() : spawn(testArgs);
    };

    const done = execute().then(outcome => {
      stopCurrent = undefined;
      pty.finish();
      this.active.delete(run.id);
      let report = '';
      try {
        report = fs.readFileSync(run.reportPath, 'utf8');
      } catch {
        // No report: the run failed before Playwright wrote one.
      }
      const summary = this.engine.results(report);
      let exit = outcome.code;
      if (debug && exit === null && report) {
        exit = summary.failed > 0 || summary.error ? 1 : 0;
      }
      const cancelled = stopping || (debug === true && !report && exit === null && outcome.error === undefined);
      if (outcome.error !== undefined) {
        const message = `could not start ${debug ? 'the run' : 'npx'}: ${outcome.error}`;
        output(`\nPlaywright BDD: ${message}\nMake sure Node.js is on the PATH.\n`);
        void vscode.window.showErrorMessage(`Playwright BDD: ${message}`);
      } else if (cancelled) {
        pty.notice('Playwright BDD: the run was cancelled.\n');
      } else {
        pty.notice(`\n${DIM}Playwright BDD: exit code ${exit}${RESET}\n`);
      }
      const finished: RunFinished = { ...summary, exit, scenario: run.label };
      this.paint(run.request.path, run.options.keepColours === true);
      this.finished.fire(finished);
      return { summary: finished, report, cancelled, error: outcome.error };
    });

    return { request: run.request, done, stop, onOutput: listener => listeners.push(listener) };
  }

  /** Paints the run's feature with the step colours of its report (`run_exited` in src/lib.rs). */
  private paint(featurePath: string, keepColours: boolean): void {
    if (!keepColours) {
      this.decorations.clear();
    }
    try {
      const text = fs.readFileSync(featurePath, 'utf8');
      this.decorations.set(featurePath, this.engine.statuses(text));
    } catch {
      // The feature file is gone; nothing to paint.
    }
  }

  dispose(): void {
    for (const run of [...this.active.values()]) {
      run.stop();
    }
    this.active.clear();
    this.finished.dispose();
    this.started.dispose();
  }
}
