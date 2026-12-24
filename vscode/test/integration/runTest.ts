// Downloads VS Code (into .vscode-test/, never into an installed editor), copies the sample project
// to a temporary folder, and runs the extension tests inside that VS Code instance. VS Code 1.90.2 is
// pinned: it is the oldest version the extension supports (engines.vscode), and newer macOS builds
// renamed the app bundle's executable, which @vscode/test-electron does not find.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runTests } from '@vscode/test-electron';

async function main(): Promise<void> {
  // PLAYWRIGHT_BDD_EXTENSION_PATH runs the same tests against an unpacked .vsix (its extension folder)
  // instead of the sources, to check the package itself.
  const extensionDevelopmentPath = process.env.PLAYWRIGHT_BDD_EXTENSION_PATH
    ? path.resolve(process.env.PLAYWRIGHT_BDD_EXTENSION_PATH)
    : path.resolve(__dirname, '..', '..', '..');
  const extensionTestsPath = path.resolve(__dirname, 'suite', 'index');
  const fixtureSource = path.join(path.resolve(__dirname, '..', '..', '..'), 'test', 'fixtures', 'sample-playwright');

  // Tests open and format files, so they work on a copy of the sample project.
  // The real path: the debugger matches breakpoints by path, and macOS's temp folder is a symlink.
  const workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'playwright-bdd-it-')));
  const fixture = path.join(workDir, 'sample-playwright');
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'pwbdd-'));
  if (process.env.PLAYWRIGHT_BDD_UNTRUSTED) {
    // Workspace Trust is on in this profile; the sample folder has not been trusted.
    fs.mkdirSync(path.join(userData, 'User'), { recursive: true });
    fs.writeFileSync(path.join(userData, 'User', 'settings.json'), JSON.stringify({ 'security.workspace.trust.enabled': true }));
  }
  fs.cpSync(fixtureSource, fixture, { recursive: true });
  // The run test needs installed packages; a folder with node_modules can be linked in for it.
  const modules = process.env.PLAYWRIGHT_BDD_NODE_MODULES;
  if (modules) {
    fs.symlinkSync(path.resolve(modules), path.join(fixture, 'node_modules'), 'dir');
  }

  try {
    // PLAYWRIGHT_BDD_COEXIST names the folder of another extension to load next to this one (the
    // Cucumber Java extension, to check that both can be installed together).
    const coexist = process.env.PLAYWRIGHT_BDD_COEXIST;
    await runTests({
      version: process.env.VSCODE_TEST_VERSION ?? '1.90.2',
      // PLAYWRIGHT_BDD_VSCODE_EXECUTABLE can name a launcher for the downloaded VS Code, used to leave
      // Workspace Trust on (test-electron always passes --disable-workspace-trust).
      vscodeExecutablePath: process.env.PLAYWRIGHT_BDD_VSCODE_EXECUTABLE,
      extensionDevelopmentPath: coexist ? [extensionDevelopmentPath, path.resolve(coexist)] : extensionDevelopmentPath,
      extensionTestsPath,
      // A short user-data folder keeps the IPC socket path under the macOS length limit.
      launchArgs: [
        fixture,
        '--disable-extensions',
        // PLAYWRIGHT_BDD_UNTRUSTED keeps the workspace untrusted, to check that no run starts there.
        ...(process.env.PLAYWRIGHT_BDD_UNTRUSTED ? [] : ['--disable-workspace-trust']),
        '--skip-release-notes',
        '--skip-welcome',
        `--user-data-dir=${userData}`,
      ],
      extensionTestsEnv: {
        PLAYWRIGHT_BDD_FIXTURE: fixture,
        PLAYWRIGHT_BDD_RUN: modules ? '1' : '',
        PLAYWRIGHT_BDD_COEXIST: coexist ? '1' : '',
        PLAYWRIGHT_BDD_UNTRUSTED: process.env.PLAYWRIGHT_BDD_UNTRUSTED ? '1' : '',
      },
    });
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(userData, { recursive: true, force: true });
  }
}

main().catch(err => {
  console.error(err);
  console.error('Extension integration tests failed.');
  process.exit(1);
});
