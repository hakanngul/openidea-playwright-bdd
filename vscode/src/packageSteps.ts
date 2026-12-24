// Step definitions of installed packages (`package_definitions` in src/packages.rs), read even when
// the project has definitions of its own: a shared library can add steps next to them (for example
// `registerCommonSteps()`). The engine uses a package definition only for a step that no project
// definition matches.

import { PlaywrightEngine } from './engine';

/**
 * Scans the entry files and relative imports of the dependencies in `root`/package.json. Packages
 * the project imports come first, so the file limit is spent on them before the others.
 */
export async function scanPackages(
  engine: PlaywrightEngine,
  root: string,
  imported: Set<string>,
  read: (path: string) => Promise<string | undefined>,
): Promise<void> {
  const manifest = await read(`${root}/package.json`);
  if (manifest === undefined) {
    return;
  }
  // Which packages, in what order and how many files are src/package_paths.rs's rules.
  const { names, maxFiles } = engine.packages(manifest, imported);
  const seen = new Set<string>();
  for (const name of names) {
    const dir = `${root}/node_modules/${name}`;
    const meta = await read(`${dir}/package.json`);
    if (meta === undefined) {
      continue;
    }
    const queue = engine.entryFiles(meta, dir);
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (seen.size >= maxFiles || seen.has(file)) {
        continue;
      }
      seen.add(file);
      const text = await read(file);
      if (text === undefined) {
        continue;
      }
      engine.scan(file, text, true);
      for (const spec of engine.imports(text)) {
        for (const candidate of engine.resolve(file, spec)) {
          if (!seen.has(candidate)) {
            queue.push(candidate);
          }
        }
      }
    }
  }
}
