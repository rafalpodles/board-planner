/**
 * Which spec files CI's second pass runs, read from the JSON report of the first: every file with a
 * test that failed, or that did not run. `--last-failed` leaves the second kind out, so the tests
 * behind a failed one in a serial file, or behind a `beforeAll`, never ran and the job was green (BP-1332).
 *
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/second-pass.ts <report> <out> [the first pass's files...]
 *
 * Writes the files to <out>. A report that is missing, unreadable or about an error outside any test
 * gives the first pass's own files, so everything runs again. Exits 1 when the report names nothing to
 * run again although the first pass failed: a stub crashed (e2e/stub-crash-reporter.ts), and that stays red.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

interface ReportedTest {
  status: string;
  expectedStatus: string;
  results: { status: string }[];
}

interface ReportedSuite {
  file: string;
  specs: { file: string; tests: ReportedTest[] }[];
  suites?: ReportedSuite[];
}

interface Report {
  config: { rootDir: string };
  suites: ReportedSuite[];
  errors: unknown[];
}

// Playwright's own definition of "did not run", from its summary line
const didNotRun = (test: ReportedTest) =>
  test.status === "skipped" && (test.results.length === 0 || test.expectedStatus !== "skipped");

/** `null` when only a whole second run can answer */
export function filesToRunAgain(report: Report, cwd: string): string[] | null {
  if (report.errors.length > 0) return null;
  const files = new Set<string>();
  const visit = (suite: ReportedSuite) => {
    for (const spec of suite.specs) {
      if (spec.tests.some((test) => test.status === "unexpected" || didNotRun(test))) {
        files.add(relative(cwd, join(report.config.rootDir, spec.file)));
      }
    }
    suite.suites?.forEach(visit);
  };
  report.suites.forEach(visit);
  return [...files];
}

function readAnswer(file: string): string[] | null {
  try {
    return filesToRunAgain(JSON.parse(readFileSync(file, "utf8")) as Report, process.cwd());
  } catch {
    return null;
  }
}

if (import.meta.main) {
  const [report, out, ...firstPass] = process.argv.slice(2);
  const again = readAnswer(report);
  if (again?.length === 0) {
    console.log("::error title=e2e second pass::the first pass failed although every test ran and none failed; see its log");
    process.exit(1);
  }
  writeFileSync(out, (again ?? firstPass).join(" "));
  console.log(again ? `running again: ${again.join(" ")}` : "the first pass left no usable report: running all of it again");
}
