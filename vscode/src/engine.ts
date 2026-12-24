// Bridge to the Rust engine (engine/, compiled to wasm). The wasm module has no imports, so it is
// instantiated synchronously and each request is one JSON round trip through its memory.

import * as fs from 'fs';

export interface Location {
  path: string;
  line: number;
  column: number;
}

export interface Marker {
  line: number;
  path: string;
  targetLine: number;
  column: number;
}

export type LensKind = 'feature' | 'scenario';

export interface Lens {
  line: number;
  kind: LensKind;
  name: string;
}

export type StepStatus = 'passed' | 'failed' | 'skipped';

export interface TreeStep {
  keyword: string;
  text: string;
  line: number;
  definitions: { path: string; line: number }[];
  status: StepStatus | null;
}

export interface TreeScenario {
  name: string;
  line: number;
  steps: TreeStep[];
}

export interface TreeFeature {
  path: string;
  name: string;
  scenarios: TreeScenario[];
}

export interface TreePayload {
  features: TreeFeature[];
  defs: number;
  steps: number;
  matched: number;
  run: { running: boolean; scenario: string } | null;
  message: string;
}

export interface ReportTest {
  title: string;
  status: StepStatus;
  steps: { title: string; status: StepStatus }[];
}

export interface RunSummary {
  passed: number;
  failed: number;
  error: string | null;
  tests: ReportTest[];
}

export interface RunPlan {
  id: string;
  label: string;
  grep: string;
  bddgenArgs: string[];
  playwrightArgs: string[];
}

/** The engine returned an error for a request. */
export class EngineError extends Error {}

interface EngineExports {
  memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  call(ptr: number, len: number): bigint;
}

export class PlaywrightEngine {
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();

  private constructor(private readonly exports: EngineExports) {}

  /** Compiles and instantiates the engine from a `.wasm` file. */
  static load(wasmPath: string): PlaywrightEngine {
    const bytes = fs.readFileSync(wasmPath);
    const module = new WebAssembly.Module(bytes);
    const instance = new WebAssembly.Instance(module, {});
    return new PlaywrightEngine(instance.exports as unknown as EngineExports);
  }

  /** Sends one JSON request and returns the parsed JSON response. */
  request<T>(op: string, body: Record<string, unknown> = {}): T {
    const input = this.encoder.encode(JSON.stringify({ op, ...body }));
    const inPtr = this.exports.alloc(input.length);
    new Uint8Array(this.exports.memory.buffer, inPtr, input.length).set(input);
    // `call` takes ownership of the input buffer.
    const packed = this.exports.call(inPtr, input.length);
    const outPtr = Number(packed >> 32n);
    const outLen = Number(packed & 0xffffffffn);
    const text = this.decoder.decode(new Uint8Array(this.exports.memory.buffer, outPtr, outLen));
    this.exports.dealloc(outPtr, outLen);
    const parsed = JSON.parse(text) as T & { error?: string };
    if (parsed && typeof parsed === 'object' && 'error' in parsed && parsed.error) {
      throw new EngineError(parsed.error);
    }
    return parsed as T;
  }

  /** Forgets every step definition. */
  reset(): void {
    this.request('reset');
  }

  /**
   * Adds the step definitions of one TypeScript or JavaScript file; returns how many it has. A
   * definition from an installed package counts only for steps no project definition matches.
   */
  scan(path: string, text: string, fromPackage = false): number {
    return this.request<{ count: number }>('scan', { path, text, package: fromPackage }).count;
  }

  /** Every definition of the step on `line` (0-based) of a feature. */
  definitions(text: string, line: number): Location[] {
    return this.request<{ locations: Location[] }>('definitions', { text, line }).locations;
  }

  markers(path: string, text: string): Marker[] {
    return this.request<{ markers: Marker[] }>('markers', { path, text }).markers;
  }

  lenses(path: string, text: string): Lens[] {
    return this.request<{ lenses: Lens[] }>('lenses', { path, text }).lenses;
  }

  tree(files: { path: string; text: string }[], running: string | null): { type: string; payload: TreePayload } {
    return this.request('tree', { files, running });
  }

  /** Reads a finished run's JSON report and keeps it for the step colours. */
  results(report: string): RunSummary {
    return this.request<RunSummary>('results', { report });
  }

  /** The 0-based lines that hold a step: the only ones that take a breakpoint. */
  stepLines(text: string): number[] {
    return this.request<{ lines: number[] }>('stepLines', { text }).lines;
  }

  statuses(text: string): { line: number; status: StepStatus }[] {
    return this.request<{ statuses: { line: number; status: StepStatus }[] }>('statuses', { text }).statuses;
  }

  format(text: string, tabSize: number, insertSpaces: boolean): string {
    return this.request<{ text: string }>('format', { text, tabSize, insertSpaces }).text;
  }

  /** The run plan of a scenario or feature; throws EngineError for an unnamed target. */
  plan(kind: LensKind, name: string, path: string, configPath: string, root: string, reporter: string | null): RunPlan {
    return this.request<RunPlan>('plan', { kind, name, path, configPath, root, reporter });
  }

  /** The source of the step reporter that prints each scenario's steps. */
  reporterSource(): string {
    return this.request<{ source: string }>('reporter').source;
  }

  /** True when a project file is bddgen output; `relPath` is relative to the workspace folder. */
  isGenerated(relPath: string, text: string): boolean {
    // Only the first line matters, so the rest of the file stays out of the request.
    return this.request<{ generated: boolean }>('generated', { path: relPath, text: text.slice(0, 300) }).generated;
  }

  /** The package names a file imports. */
  importedPackages(text: string): string[] {
    return this.request<{ names: string[] }>('importedPackages', { text }).names;
  }

  /** The dependencies of a package.json to read for steps, imported ones first, and the file limit. */
  packages(manifest: string, imported: Iterable<string>): { names: string[]; maxFiles: number } {
    return this.request('packages', { text: manifest, imported: [...imported] });
  }

  dependencies(manifest: string): string[] {
    return this.request<{ names: string[] }>('dependencies', { text: manifest }).names;
  }

  entryFiles(manifest: string, dir: string): string[] {
    return this.request<{ files: string[] }>('entryFiles', { text: manifest, dir }).files;
  }

  imports(text: string): string[] {
    return this.request<{ specs: string[] }>('imports', { text }).specs;
  }

  resolve(from: string, spec: string): string[] {
    return this.request<{ candidates: string[] }>('resolve', { from, spec }).candidates;
  }
}
