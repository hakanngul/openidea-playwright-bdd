// Breakpoints in feature files. The JavaScript debugger binds them through the source map of the
// spec bddgen generates. playwright-bdd writes that map only with `sourceMaps: true`, so for a debug
// run without it, the map is added here from the line table bddgen always writes in the spec
// (`bddFileData`). The generated files are rewritten by every bddgen run. No VS Code API is used.

import * as fs from 'fs';
import * as path from 'path';

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function vlq(value: number): string {
  let rest = value < 0 ? (-value << 1) | 1 : value << 1;
  let out = '';
  do {
    const digit = rest & 31;
    rest >>>= 5;
    out += BASE64[rest > 0 ? digit | 32 : digit];
  } while (rest > 0);
  return out;
}

interface FileData {
  pwTestLine: number;
  pickleLine: number;
  steps?: { pwStepLine: number; gherkinStepLine: number }[];
}

/** The feature a generated spec came from, as bddgen writes it in the first line. */
export function generatedFrom(spec: string): string | undefined {
  return /^\/\/ Generated from: (.+?)\r?$/m.exec(spec.slice(0, 1000))?.[1];
}

/** Spec line to feature line (both 1-based), from the spec's `bddFileData` table. */
export function lineTable(spec: string): Map<number, number> {
  const table = new Map<number, number>();
  const block = /\/\/ bdd-data-start\r?\n([\s\S]*?)\r?\n\]; \/\/ bdd-data-end/.exec(spec)?.[1];
  for (const row of block?.split(/\r?\n/) ?? []) {
    let data: FileData;
    try {
      data = JSON.parse(row.trim().replace(/,$/, '')) as FileData;
    } catch {
      continue;
    }
    table.set(data.pwTestLine, data.pickleLine);
    for (const step of data.steps ?? []) {
      table.set(step.pwStepLine, step.gherkinStepLine);
    }
  }
  return table;
}

/** The spec with an inline source map to `source`, or undefined when it has one or has no line table. */
export function withSourceMap(spec: string, source: string): string | undefined {
  if (spec.includes('//# sourceMappingURL=data:')) {
    return undefined;
  }
  const table = lineTable(spec);
  if (table.size === 0) {
    return undefined;
  }
  let previous = 0;
  const mappings: string[] = [];
  for (let line = 1; line <= Math.max(...table.keys()); line++) {
    const original = table.get(line);
    if (original === undefined) {
      mappings.push('');
      continue;
    }
    // Generated column 0, source 0, original line (relative to the last one), original column 0.
    mappings.push(`AA${vlq(original - 1 - previous)}A`);
    previous = original - 1;
  }
  const map = { version: 3, sources: [source], names: [], mappings: mappings.join(';') };
  const url = `data:application/json;charset=utf-8;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}`;
  return `${spec.replace(/\s*$/, '')}\n//# sourceMappingURL=${url}\n`;
}

/** The generated specs below `dir`, outside node_modules. */
function generatedSpecs(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== 'node_modules' && entry.name !== '.git') {
      generatedSpecs(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.feature.spec.js')) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Adds the missing source maps to the specs bddgen wrote under the Playwright folder. Returns the
 * specs that have no map and no line table, so their feature breakpoints cannot be hit.
 */
export function addSourceMaps(cwd: string): string[] {
  const unmapped: string[] = [];
  for (const file of generatedSpecs(cwd)) {
    const spec = fs.readFileSync(file, 'utf8');
    const feature = generatedFrom(spec);
    if (!feature || spec.includes('//# sourceMappingURL=data:')) {
      continue;
    }
    const source = path.relative(path.dirname(file), path.resolve(cwd, feature)).replace(/\\/g, '/');
    const mapped = withSourceMap(spec, source);
    if (mapped === undefined) {
      unmapped.push(file);
    } else {
      fs.writeFileSync(file, mapped);
    }
  }
  return unmapped;
}
