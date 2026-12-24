// Helpers for running Playwright in a terminal. They do not use the VS Code API, so the unit tests
// can run them with plain Node.

import * as cp from 'child_process';

/** Playwright prints colours only when it is told to: its stdout is a pipe here, not a terminal. */
export const FORCE_COLOR_ENV = { FORCE_COLOR: '1' } as const;

/** How long a stopped run gets after SIGTERM before its process group is killed. */
const KILL_GRACE_MS = 3000;

const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const RESET = '\x1b[0m';

/**
 * A terminal moves down on a line feed but does not return to the first column, so every line feed
 * from the run needs a carriage return in front of it. Lines that already end in CR LF are kept.
 */
export function toTerminalNewlines(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}

/**
 * Colours the step lines of a run. Playwright colours its own lines when FORCE_COLOR is set, so a
 * line that already has colour codes is left alone; the plain lines printed by the step reporter
 * are coloured here: green for a passed step (✓), red for a failed one (✘). The reset codes that
 * Playwright prints inside a coloured line put the colour back after them.
 */
export function colourStepLine(line: string): string {
  if (line.includes('\x1b[')) {
    return line;
  }
  if (line.includes('✓')) {
    return `${GREEN}${line}${RESET}`;
  }
  if (line.includes('✘')) {
    return `${RED}${line}${RESET}`;
  }
  return line;
}

/**
 * Colours the step lines of a run as they arrive. Output comes in chunks that can end in the middle
 * of a line, so the text after the last line feed waits for the next chunk (or for `flush`).
 */
export class StepColourer {
  private pending = '';

  push(chunk: string): string {
    const text = this.pending + chunk;
    const lastBreak = text.lastIndexOf('\n');
    if (lastBreak < 0) {
      this.pending = text;
      return '';
    }
    this.pending = text.slice(lastBreak + 1);
    return text
      .slice(0, lastBreak + 1)
      .split(/(\r?\n)/)
      .map(part => (part === '\n' || part === '\r\n' ? part : colourStepLine(part)))
      .join('');
  }

  /** The text still waiting for its line feed, coloured, once the run has ended. */
  flush(): string {
    const rest = this.pending;
    this.pending = '';
    return colourStepLine(rest);
  }
}

/**
 * Spawns a run so that it leads its own process group on Unix. Playwright starts its workers as
 * child processes, so the whole group can be stopped together.
 */
export function spawnInOwnGroup(
  executable: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; shell: boolean },
): cp.ChildProcess {
  return cp.spawn(executable, args, { ...options, detached: process.platform !== 'win32' });
}

/**
 * Stops a run and every process it started. On Windows `taskkill /T` walks the tree. On Unix the
 * group gets SIGTERM and, if anything is still alive after a short grace period, SIGKILL.
 */
export function stopProcessTree(child: cp.ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  if (process.platform === 'win32') {
    cp.spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  signalGroup(pid, 'SIGTERM');
  const timer = setTimeout(() => signalGroup(pid, 'SIGKILL'), KILL_GRACE_MS);
  timer.unref();
  child.once('close', () => clearTimeout(timer));
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group has already exited.
  }
}
