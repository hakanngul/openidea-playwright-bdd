// Runs Playwright under VS Code's built-in JavaScript debugger. Playwright's workers are child
// processes, which the debugger attaches to on its own. The output is passed back, so a debug run
// writes to the same terminal as a plain run.

import * as vscode from 'vscode';
import { debugLaunchSettings } from './debugLaunch';

const RUN_KEY = '__playwrightBddRun';
const DEBUG_TYPE = 'pwa-node';

export interface DebugLaunch {
  folder: vscode.WorkspaceFolder;
  cwd: string;
  /** The arguments of `npx`, starting with `playwright`. */
  args: string[];
  env: Record<string, string | null>;
  name: string;
  onOutput: (text: string) => void;
}

export interface DebugRun {
  /** Ends when the debug session has ended; `error` when it could not start. */
  done: Promise<{ error?: string }>;
  stop(): void;
}

export class PlaywrightDebugger implements vscode.Disposable {
  private readonly outputs = new Map<string, (text: string) => void>();
  private readonly registration: vscode.Disposable;
  private next = 0;

  constructor() {
    this.registration = vscode.debug.registerDebugAdapterTrackerFactory(DEBUG_TYPE, {
      createDebugAdapterTracker: session => {
        const write = this.outputs.get(runOf(session));
        return write && {
          onDidSendMessage: (message: { type?: string; event?: string; body?: { category?: string; output?: string } }) => {
            const { category, output } = message.body ?? {};
            if (message.type === 'event' && message.event === 'output' && (category === 'stdout' || category === 'stderr') && output) {
              write(output);
            }
          },
        };
      },
    });
  }

  launch(launch: DebugLaunch): DebugRun {
    const run = `${Date.now()}-${this.next++}`;
    this.outputs.set(run, launch.onOutput);
    let session: vscode.DebugSession | undefined;
    let stopped = false;
    const listeners: vscode.Disposable[] = [];
    const done = new Promise<{ error?: string }>(resolve => {
      const end = (result: { error?: string }) => {
        listeners.forEach(listener => listener.dispose());
        this.outputs.delete(run);
        resolve(result);
      };
      listeners.push(
        vscode.debug.onDidStartDebugSession(started => {
          if (!session && !started.parentSession && runOf(started) === run) {
            session = started;
            if (stopped) {
              void vscode.debug.stopDebugging(session);
            }
          }
        }),
        vscode.debug.onDidTerminateDebugSession(ended => {
          if (ended.id === session?.id) {
            end({});
          }
        }),
      );
      const settings = debugLaunchSettings(launch.cwd, launch.folder.uri.fsPath, launch.args, process.env);
      const configuration: vscode.DebugConfiguration = {
        type: DEBUG_TYPE,
        request: 'launch',
        name: launch.name,
        cwd: launch.cwd,
        runtimeExecutable: settings.runtimeExecutable,
        runtimeArgs: settings.runtimeArgs,
        env: { ...launch.env, ...settings.env },
        console: 'internalConsole',
        outputCapture: 'std',
        autoAttachChildProcesses: true,
        sourceMaps: true,
        // No guessing from the specs on disk: Playwright runs a transformed copy, whose lines differ, so a
        // guessed breakpoint stops on the wrong line. Breakpoints bind when each script loads.
        outFiles: [],
        resolveSourceMapLocations: settings.resolveSourceMapLocations,
        skipFiles: settings.skipFiles,
        [RUN_KEY]: run,
      };
      vscode.debug.startDebugging(launch.folder, configuration).then(
        started => {
          if (!started) {
            end({ error: 'the debugger did not start.' });
          }
        },
        (error: unknown) => end({ error: error instanceof Error ? error.message : String(error) }),
      );
    });
    return {
      done,
      stop: () => {
        stopped = true;
        if (session) {
          void vscode.debug.stopDebugging(session);
        }
      },
    };
  }

  dispose(): void {
    this.registration.dispose();
    this.outputs.clear();
  }
}

/** The run a session belongs to; child sessions (workers) inherit their parent's. */
function runOf(session: vscode.DebugSession): string {
  for (let current: vscode.DebugSession | undefined = session; current; current = current.parentSession) {
    const run: unknown = current.configuration[RUN_KEY];
    if (typeof run === 'string') {
      return run;
    }
  }
  return '';
}
