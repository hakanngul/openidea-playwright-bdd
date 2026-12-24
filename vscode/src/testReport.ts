// Reads Playwright's JSON report into per-test results for the Testing API. No VS Code API is used.

export type Outcome = 'passed' | 'failed' | 'skipped';

export interface ReportedTest {
  /** The titles from the file suite down to the test itself. */
  titles: string[];
  status: Outcome;
  duration: number;
  message?: string;
}

interface Suite {
  title?: string;
  suites?: Suite[];
  specs?: {
    title?: string;
    tests?: { results?: { status?: string; duration?: number; error?: { message?: string } }[] }[];
  }[];
}

const ANSI = /\x1b\[[0-9;]*m/g;

export function reportedTests(report: string): ReportedTest[] {
  let root: Suite;
  try {
    root = JSON.parse(report) as Suite;
  } catch {
    return [];
  }
  const out: ReportedTest[] = [];
  const walk = (suite: Suite, titles: string[]) => {
    for (const spec of suite.specs ?? []) {
      // One entry per Playwright project; the last result of each is its final one (retries).
      for (const test of spec.tests ?? []) {
        const result = test.results?.[test.results.length - 1];
        const status: Outcome =
          result?.status === 'passed' ? 'passed' : result === undefined || result.status === 'skipped' ? 'skipped' : 'failed';
        out.push({
          titles: [...titles, spec.title ?? ''],
          status,
          duration: result?.duration ?? 0,
          message: result?.error?.message?.replace(ANSI, ''),
        });
      }
    }
    for (const child of suite.suites ?? []) {
      walk(child, [...titles, child.title ?? '']);
    }
  };
  walk(root, []);
  return out;
}

/** True when a title path (without its file) holds the scenario; `<name>` placeholders match any value. */
export function isScenario(test: ReportedTest, feature: string, scenario: string): boolean {
  if (!test.titles[0]?.includes(feature)) {
    return false;
  }
  const escaped = scenario
    .trim()
    .split(/<[^<>]+>/)
    .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*?');
  const pattern = new RegExp(`^${escaped}$`);
  return test.titles.slice(1).some(title => pattern.test(title.trim()));
}
