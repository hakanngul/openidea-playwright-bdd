// Unit tests for the run helpers that do not need VS Code: terminal line endings, colouring the step
// lines, and stopping a run together with the processes it started. Run with `npm run test:unit`.

import * as assert from 'node:assert/strict';
import * as cp from 'node:child_process';
import { test } from 'node:test';
import { FORCE_COLOR_ENV, spawnInOwnGroup, StepColourer, stopProcessTree, toTerminalNewlines, colourStepLine } from '../../src/buildProcess';

test('a bare line feed becomes CR LF, and existing CR LF pairs are kept', () => {
  assert.equal(toTerminalNewlines('a\nb\n'), 'a\r\nb\r\n');
  assert.equal(toTerminalNewlines('a\r\nb'), 'a\r\nb');
  assert.equal(toTerminalNewlines('no newline'), 'no newline');
});

test('plain step lines are coloured: green for ✓, red for ✘, others untouched', () => {
  assert.equal(colourStepLine('    ✓  Given I open the shop'), '\x1b[32m    ✓  Given I open the shop\x1b[0m');
  assert.equal(colourStepLine('    ✘  Then it fails'), '\x1b[31m    ✘  Then it fails\x1b[0m');
  assert.equal(colourStepLine('  Scenario: Eating'), '  Scenario: Eating');
  assert.equal(colourStepLine('\x1b[31m  1 failed\x1b[39m'), '\x1b[31m  1 failed\x1b[39m', 'lines Playwright coloured are left alone');
});

test('the step colourer waits for the end of a line across chunks', () => {
  const colourer = new StepColourer();
  assert.equal(colourer.push('    ✓  Given I'), '', 'an unfinished line is held back');
  assert.equal(colourer.push(' open the shop\n  Scenario: x\n'), '\x1b[32m    ✓  Given I open the shop\x1b[0m\n  Scenario: x\n');
  assert.equal(colourer.push('    ✘  Then it fails'), '');
  assert.equal(colourer.flush(), '\x1b[31m    ✘  Then it fails\x1b[0m');
  assert.equal(colourer.flush(), '', 'nothing is left after a flush');
});

test('FORCE_COLOR asks Playwright for colours when its output is a pipe', () => {
  assert.deepEqual(FORCE_COLOR_ENV, { FORCE_COLOR: '1' });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(what: string, probe: () => boolean, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!probe()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

test('stopping a run ends it and the child processes it started', { skip: process.platform === 'win32' }, async () => {
  // The shell starts a background child and prints its pid; stopping the run must kill both.
  const child = spawnInOwnGroup('sh', ['-c', 'sleep 30 & echo $!; wait'], { cwd: process.cwd(), env: process.env, shell: false });
  let childPid = 0;
  await new Promise<void>((resolve, reject) => {
    child.stdout?.on('data', (chunk: Buffer) => {
      const pid = Number(chunk.toString().trim());
      if (pid > 0 && childPid === 0) {
        childPid = pid;
        resolve();
      }
    });
    child.on('error', reject);
  });
  assert.ok(alive(childPid), 'the background child runs');
  const closed = new Promise(resolve => child.once('close', resolve));
  stopProcessTree(child);
  await closed;
  await waitUntil('the child to stop', () => !alive(childPid));
});

test('the helper stops nothing when the run has already ended', () => {
  const done = cp.spawnSync('true');
  assert.equal(done.status, 0);
  const child = cp.spawn('true', [], { detached: true });
  return new Promise<void>(resolve => {
    child.once('close', () => {
      assert.doesNotThrow(() => stopProcessTree(child));
      resolve();
    });
  });
});
