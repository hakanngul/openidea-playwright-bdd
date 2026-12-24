// How a debug run starts Playwright, and which scripts the debugger reads. No VS Code API is used.
// The CLI is started with node, not npx: the debugger attaches to every Node process, so npx would
// bring npm itself into the session, with a warning for each of its missing source maps.

import * as fs from 'fs';
import * as path from 'path';

export interface DebugLaunchSettings {
  runtimeExecutable: string;
  runtimeArgs: string[];
  /** Variables to set on top of the run's own. */
  env: Record<string, string>;
  skipFiles: string[];
  resolveSourceMapLocations: string[];
}

/** Dependencies that never hold step definitions. */
const TOOLING = /^(playwright|playwright-core|playwright-bdd|typescript|@playwright\/.*|@types\/.*)$/;

/** `dir` and the folders above it. */
function upwards(dir: string): string[] {
  const parent = path.dirname(dir);
  return parent === dir ? [dir] : [dir, ...upwards(parent)];
}

/** The CLI that `npx playwright` would run from `cwd`. */
function playwrightCli(cwd: string): string | undefined {
  return upwards(cwd)
    .flatMap(dir => ['@playwright/test', 'playwright'].map(name => path.join(dir, 'node_modules', name, 'cli.js')))
    .find(file => fs.existsSync(file));
}

/** The dependencies of the project that may hold step definitions (the packages the index scans). */
function stepPackages(dirs: string[]): string[] {
  const names = new Set<string>();
  for (const dir of dirs) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as Record<string, object | undefined>;
      Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).forEach(name => names.add(name));
    } catch {
      // No readable package.json here.
    }
  }
  return [...names].filter(name => !TOOLING.test(name)).sort();
}

/**
 * `args` are the arguments of `npx`, starting with `playwright`; `base` is the environment the
 * debugger starts from.
 */
export function debugLaunchSettings(cwd: string, root: string, args: string[], base: NodeJS.ProcessEnv): DebugLaunchSettings {
  const included = stepPackages([cwd, root]).map(name => `**/node_modules/${name}/**`);
  const cli = playwrightCli(cwd);
  // npx puts the installed tools on the PATH; a `webServer` command in the config may rely on that.
  const pathKey = Object.keys(base).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
  const bins = upwards(cwd).map(dir => path.join(dir, 'node_modules', '.bin'));
  return {
    runtimeExecutable: cli ? 'node' : 'npx',
    runtimeArgs: cli ? [cli, ...args.slice(1)] : args,
    env: cli ? { [pathKey]: [...bins, base[pathKey]].filter(Boolean).join(path.delimiter) } : {},
    // A later pattern overrides an earlier one.
    skipFiles: ['<node_internals>/**', '**/node_modules/**', ...included.map(glob => `!${glob}`)],
    resolveSourceMapLocations: ['**', '!**/node_modules/**', ...included],
  };
}
