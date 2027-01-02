import { describe, expect, it } from "vitest";
import { commandNotFound, packageNotFound, suiteFailure } from "./suite-failure.js";
import { scrub } from "../scrub.js";

const HERE = "/private/tmp/w/BP-1.aaaaaaaaaaaa";
const BASE = "/private/tmp/w/BP-1.bbbbbbbbbbbb";

const of = (stdout: string, directory = HERE) => suiteFailure({ code: 1, stdout, stderr: "" }, [directory]);

// Each is what the runner printed for a suite with one failing test in a group and one outside it
const PRINTED: [string, string, string[]][] = [
  [
    "vitest",
    ` ❯ v/a.test.js (3 tests | 2 failed) 4ms
     × adds > up 3ms

⎯⎯⎯⎯⎯⎯ Failed Suites 1 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  v/b.test.js [ v/b.test.js ]
Error: Cannot find module './nope.js' imported from ${HERE}/v/b.test.js

⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  |unit| v/a.test.js > sum > adds > up
AssertionError: expected 1 to be 2 // Object.is equality

 FAIL  |unit| v/a.test.js > top
Error: x

 Test Files  2 failed (2)
      Tests  2 failed | 1 passed (3)`,
    ["v/b.test.js", "|unit| v/a.test.js > sum > adds > up", "|unit| v/a.test.js > top"],
  ],
  [
    "vitest, for an error no test caught",
    `Vitest caught 1 unhandled error during the test run.

⎯⎯⎯⎯ Unhandled Rejection ⎯⎯⎯⎯⎯
Error: late
This error originated in "v/a.test.js" test file. It doesn't mean the error was thrown inside the file itself, but while it was running.`,
    ["unhandled error", "v/a.test.js > unhandled error"],
  ],
  [
    "jest",
    `PASS j/c.test.js
FAIL j/b.test.js
  ● Test suite failed to run

    Cannot find module './nope' from 'j/b.test.js'

FAIL j/a.test.js (5.1 s)
  ● Console

    console.log
      hi

  ● sum › adds › up

    expect(received).toBe(expected) // Object.is equality

  ● top

Test Suites: 2 failed, 1 passed, 3 total`,
    ["j/a.test.js › sum › adds › up", "j/a.test.js › top", "j/b.test.js › Test suite failed to run"],
  ],
  [
    "mocha",
    `
  1) top
  sum
    ✔ ok
    inner
      2) adds


  1 passing (2ms)
  2 failing

  1) top:
     Error: y
      at Context.<anonymous> (m/a.js:2:21)

  2) sum
       inner
         adds:
     Error: x
`,
    ["sum › inner › adds", "top"],
  ],
  [
    "node --test",
    `▶ sum
  ✖ adds (0.473041ms)
  ✔ ok (0.042042ms)
✖ sum (0.90025ms)
✖ top (0.034208ms)
ℹ fail 2

✖ failing tests:

test at n/a.test.mjs:2:21
✖ adds (0.473041ms)
  AssertionError [ERR_ASSERTION]: 1 == 2

test at n/a.test.mjs:3:1
✖ top (0.034208ms)
  Error: y`,
    ["n/a.test.mjs › adds", "n/a.test.mjs › top"],
  ],
  [
    "node --test as TAP",
    `TAP version 13
# Subtest: top
not ok 1 - top
  ---
  duration_ms: 0.034084
  type: 'test'
  location: '${HERE}/n/a.test.mjs:3:1'
  ...
not ok 2 - later # TODO not written
ok 3 - fine`,
    ["n/a.test.mjs › top"],
  ],
  ["any other TAP", "not ok 1 adds\nok 2 takes\nnot ok 3 - divides # time=3ms\n1..3", ["adds", "divides"]],
  [
    "Playwright",
    `  1) [desk] › p/a.spec.js:2:26 › sum › adds ────────────────────────

    Error: expect(received).toBe(expected) // Object.is equality

  1 failed
    [desk] › p/a.spec.js:2:26 › sum › adds ─────────────────────────`,
    ["[desk] › p/a.spec.js › sum › adds"],
  ],
  [
    "pytest",
    `=========================== short test summary info ============================
FAILED test_a.py::T::test_x - AssertionError: 1 != 2
FAILED test_a.py::test_p[c - d] - AssertionError: assert 'c - d' == 1
FAILED test_a.py::test_p[c - e] - AssertionError: assert 'c - e' == 1
ERROR test_b.py
========================= 3 failed, 1 passed in 0.02s ==========================`,
    ["test_a.py::T::test_x", "test_a.py::test_p[c - d]", "test_a.py::test_p[c - e]", "test_b.py"],
  ],
  [
    "unittest",
    `======================================================================
ERROR: test_y (test_a.T)
----------------------------------------------------------------------
======================================================================
FAIL: test_x (test_a.T)
----------------------------------------------------------------------
FAILED (failures=1, errors=1)`,
    ["test_x (test_a.T)", "test_y (test_a.T)"],
  ],
  [
    "go test",
    `# ex.com/m/b [ex.com/m/b.test]
b/b_test.go:3:27: undefined: undefined
--- FAIL: TestX (0.00s)
    --- FAIL: TestX/sub_one (0.00s)
        a_test.go:3: x
FAIL
FAIL\tex.com/m/a\t0.313s
ok  \tex.com/m/c\t0.1s
FAIL\tex.com/m/b [build failed]
FAIL`,
    ["ex.com/m/a TestX", "ex.com/m/a TestX/sub_one", "ex.com/m/b"],
  ],
  [
    "cargo test",
    `     Running unittests src/lib.rs (target/debug/deps/money-3f2a9c81d0e4b7aa)
test tests::ok ... ok
test tests::adds ... FAILED
   Doc-tests money
test src/lib.rs - add (line 3) ... FAILED`,
    ["money src/lib.rs - add", "money tests::adds"],
  ],
  [
    "Maven",
    `[ERROR] Tests run: 2, Failures: 1, Errors: 0, Skipped: 0, Time elapsed: 0.071 s <<< FAILURE! -- in x.ATest
[ERROR] x.ATest.bad -- Time elapsed: 0.006 s <<< FAILURE!
[ERROR] Tests run: 2, Failures: 1, Errors: 0, Skipped: 0`,
    ["x.ATest.bad"],
  ],
  ["Gradle", "> Task :test FAILED\n\nATest > bad() FAILED\n    org.opentest4j.AssertionFailedError at ATest.java:1\n\n2 tests completed, 1 failed", ["ATest > bad()"]],
  ["RSpec", "Failed examples:\n\nrspec ./spec/sum_spec.rb:4 # sum adds\nrspec './spec/sum_spec.rb[1:2]' # sum takes", ["./spec/sum_spec.rb sum adds", "./spec/sum_spec.rb sum takes"]],
];

describe("the failing tests a suite names", () => {
  it.each(PRINTED)("are read from %s", (_runner, output, tests) => {
    expect(of(output).tests).toEqual([...tests].sort());
  });

  it("are read through colour, and with the run's own directory out of them", () => {
    expect(of(`\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m ${HERE}/a.test.ts\u001b[2m > \u001b[22madds`).tests).toEqual(["a.test.ts > adds"]);
  });

  it("are all of them, however far from the end, where the gate's own message keeps the last lines only", () => {
    const warnings = "(node:1) Warning: something\n".repeat(5000);
    expect(of(` FAIL  a.test.ts > adds\n${warnings}`).tests).toEqual(["a.test.ts > adds"]);
  });

  it("stay two where two long names begin alike", () => {
    const long = "x".repeat(600);
    expect(of(` FAIL  a.test.ts > ${long}1\n FAIL  a.test.ts > ${long}2`).tests).toHaveLength(2);
  });

  it("are as many as the runner named, where two of them have one name", () => {
    const leaf = (line: number) => `test at n/a.test.mjs:${line}:3\n✖ adds (0.4ms)\n  AssertionError`;
    expect(of([leaf(3), leaf(9)].join("\n\n")).tests).toEqual(["n/a.test.mjs › adds", "n/a.test.mjs › adds"]);
    expect(of(" FAIL  a.test.ts > adds\n FAIL  a.test.ts > adds").tests).toHaveLength(2);
    const tap = (file: string) => `not ok 1 - adds\n  ---\n  location: '${HERE}/${file}:3:1'\n  ...`;
    expect(of([tap("a.mjs"), tap("b.mjs"), "not ok 3 - adds"].join("\n")).tests).toEqual(["a.mjs › adds", "adds", "b.mjs › adds"]);
  });

  it("are none for a runner that names none", () => {
    expect(of("3 checks failed").tests).toEqual([]);
  });
});

describe("the output of a suite that names no test", () => {
  const printed = (directory: string, seconds: string, pid: number, lines = ["check a is wrong", "check b is wrong"]) =>
    [`running in ${directory}/app`, ...lines, `(node:${pid}) Warning: old`, `BUILD FAILED in ${seconds}`, `cp-gate-x${pid}/out`].join("\n");

  it("reads the same in another directory, order, process and time", () => {
    const here = of(printed(HERE, "12s", 11));
    const there = of(printed(BASE, "1m 48s", 92, ["check b is wrong", "check a is wrong"]), BASE);
    expect(here.fingerprint).not.toBe("");
    expect(there.fingerprint).toBe(here.fingerprint);
  });

  it("reads differently where one more thing is wrong", () => {
    const here = of(printed(HERE, "12s", 11));
    expect(of(printed(HERE, "12s", 11, ["check a is wrong", "check b is wrong", "check c is wrong"])).fingerprint).not.toBe(here.fingerprint);
  });

  it("keeps a number in a line no runner is known to print", () => {
    for (const line of ["3 checks failed", "check done in 3s", "3% of routes are slow"]) expect(of(line).fingerprint).not.toBe(of(line.replace("3", "4")).fingerprint);
  });

  it("reads differently where a line comes twice", () => {
    expect(of("the same\nthe same").fingerprint).not.toBe(of("the same").fingerprint);
  });

  it("has no fingerprint when it printed nothing, so two silent failures are not one", () => {
    expect(of("\n  \n").fingerprint).toBe("");
  });

  it("keeps its last lines for a person", () => {
    expect(of(Array.from({ length: 30 }, (_, line) => `line ${line}`).join("\n")).lastLines).toEqual(Array.from({ length: 8 }, (_, line) => `line ${line + 22}`));
  });
});

describe("what it printed beside the tests it names", () => {
  const lines = (stdout: string, directory = HERE) => of(stdout, directory).lines;
  const keptOf = (stdout: string) => [...(lines(stdout) ?? [])];

  it.each([
    "run gofmt on:",
    "f.go",
    "+export const generated = 2;",
    "src/b.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
    "src/b.ts:12:5 - error TS2322",
    "a.py:12:1: E501 line too long",
    "a.py:12: error: Incompatible types",
    "12:5  error  'x' is never used  no-unused-vars",
    "Coverage: 12% (required: 80%)",
    "ERROR: Coverage for lines (49.9%) does not meet global threshold (80%)",
    "a.ts | 85.7 | 100 | 66.6 | 85.7 |",
    "render: 212ms (budget 200ms)",
    "✖ render (212ms)",
    "× render 212ms",
    "⚠ render (212.5ms)",
    "--- SLOW: render (2.01s)",
    "- 212 ms: a.ts:1:2 is slow",
    "﹣ render (212.5ms)",
    "rendered in 212ms",
    "Time: 212 ms",
    "dist/app.js:512000 (limit 500000)",
    "dist/app.js (512000)",
    "12 skipped",
    "12 skipped (at most 10)",
    "Tests: 12 skipped (at most 10)",
    "3 files passed, 4 failed",
    "ok 12 of 20 files",
    "PASS 12 of 20",
    "listening on 127.0.0.1:54321",
    "2027-01-02T03:04:05.678Z started",
    "hash(0x1f)",
    "goroutine 7 leaked",
    "▶ checking f.go",
  ])("holds `%s` as it is printed, since no runner is known to print it", (line) => {
    expect(keptOf(`\n${line}\n`)).toEqual([[line, 1]]);
  });

  it.each([
    ["V8", "    at expect (src/a.ts:12:5)", "at expect (src/a.ts)"],
    ["V8 without a name", "    at node:internal/test:12:5 {", "at node:internal/test {"],
    ["vitest", " ❯ run src/a.ts:12:5", "❯ run src/a.ts"],
    ["Python", '  File "a.py", line 12, in <module>', 'File "a.py", line , in <module>'],
    ["pytest", "src/a.py:12: ValueError", "src/a.py: ValueError"],
    ["Java", "\tat x.ATest.bad(ATest.java:12)", "at x.ATest.bad(ATest.java)"],
    ["Go", "\t/go/src/testing.go:2195 +0xc4", "/go/src/testing.go"],
    ["a call in Go", "testing.tRunner(0x323274fda248, 0x10486b710)", "testing.tRunner"],
    ["a panic in Go", "panic({0x104860280?, 0x323274f3e180?})", "panic"],
    ["a goroutine", "goroutine 4 [running]:", "goroutine [running]:"],
    ["where a goroutine is from", "created by testing.(*T).Run in goroutine 12", "created by testing.(*T).Run in goroutine"],
  ])("leaves the place out of a stack frame of %s", (_of, line, kept) => {
    expect(keptOf(line)).toEqual([[kept, 1]]);
  });

  it.each([
    ["vitest", "     × adds > up 3ms", "× adds > up"],
    ["a retried test of vitest's", "   × adds 4ms (retry x2)", "× adds (retry x2)"],
    ["a repeated test of vitest's", " × v/s.test.js > adds 4ms (retry x3) (repeat x2)", "× v/s.test.js > adds (retry x3) (repeat x2)"],
    ["a test of node --test's that is to do", "  ⚠ adds (0.082ms) # TODO", "⚠ adds # TODO"],
    ["a skipped test of go's", "    --- SKIP: TestX/a (0.01s)", "--- SKIP: TestX/a"],
    ["a group of vitest's", "   ❯ sum (3) 4ms", "❯ sum"],
    ["jest", "  ✕ adds (2 ms)", "✕ adds"],
    ["a file of jest's", "FAIL j/a.test.js (5.1 s)", "FAIL j/a.test.js"],
    ["node --test", "  ✖ adds (0.47ms)", "✖ adds"],
    ["Playwright", "  ✘  12 [desk] › a.spec.ts:2:26 › adds (1.2s)", "✘ [desk] › a.spec.ts:2:26 › adds"],
    ["Playwright's list", "  12) [desk] › a.spec.ts:2:26 › adds ───", "[desk] › a.spec.ts:2:26 › adds ───"],
    ["mocha", "      12) adds", "adds"],
    ["TAP", "not ok 12 - adds", "not ok - adds"],
    ["pytest", "test_a.py::test_x FAILED               [ 40%]", "test_a.py::test_x FAILED"],
    ["go", "    --- FAIL: TestX/a (0.01s)", "--- FAIL: TestX/a"],
    ["a package of go's", "FAIL\tex.com/m/a\t0.3s", "FAIL\tex.com/m/a"],
    ["Maven", "[ERROR] x.ATest.bad -- Time elapsed: 0.006 s <<< FAILURE!", "[ERROR] x.ATest.bad -- Time elapsed:  <<< FAILURE!"],
    ["Gradle", "BUILD FAILED in 1m 3s", "BUILD FAILED"],
    ["npm's log", "npm error A complete log of this run can be found in: /c/_logs/2027-01-02T03_04_05_678Z-debug-0.log", "npm error A complete log of this run can be found in:"],
    ["a skipped test of node --test's", "  ﹣ later (0.048ms) # no db", "﹣ later # no db"],
    ["a skipped test of Playwright's", "  -   6 [desk] › a.spec.ts:2:26 › later", "- [desk] › a.spec.ts:2:26 › later"],
    ["a skipped test of pytest's", "test_a.py::test_x SKIPPED (no [db] now)        [ 66%]", "test_a.py::test_x SKIPPED (no [db] now)"],
    ["an expected failure of pytest's", "test_a.py::test_x XFAIL                        [ 66%]", "test_a.py::test_x XFAIL"],
    ["an expected failure of pytest's that passed", "test_a.py::test_x XPASS (known)                [ 66%]", "test_a.py::test_x XPASS (known)"],
    ["vitest --reporter=verbose", " × v/s.test.js > g > bad 3ms", "× v/s.test.js > g > bad"],
    ["a project in vitest --reporter=verbose", " × |unit| v/s.test.js > g > bad 3ms", "× |unit| v/s.test.js > g > bad"],
    ["a warning of Node's", "(node:4711) Warning: old", "(node) Warning: old"],
  ])("leaves how long it took and which it was out of a failure of %s", (_of, line, kept) => {
    expect(keptOf(line)).toEqual([[kept, 1]]);
  });

  it.each([
    ["vitest", " ✓ |unit| src/a.test.ts (3 tests) 4ms\n   ✓ adds 312ms\n⎯⎯⎯⎯⎯⎯⎯⎯[1/2]⎯\n Test Files  3 passed (3)\n      Tests  7 passed (7)\n   Start at  00:47:32\n   Duration  69ms (worker 96%, environment 4%)"],
    ["jest", "PASS j/c.test.js (5.1 s)\n  ✓ adds (2 ms)\nTests:       1 passed, 1 total\nSnapshots:   0 total\nTime:        0.149 s, estimated 1 s"],
    ["mocha", "    ✔ ok\n  1 passing (2ms)"],
    ["node --test", "▶ sum\n  ✔ ok (0.04ms)\n✔ sum (0.1ms)\nℹ tests 3\nℹ suites 1\nℹ pass 1\nℹ fail 0\nℹ duration_ms 35.33"],
    ["TAP", "# Subtest: ok\nok 2 - ok\n  ---\n  duration_ms: 0.04\n  type: 'test'\n  ...\n1..2\n# tests 2\n# pass 2\n# duration_ms 12.1"],
    ["Playwright", "Running 3 tests using 2 workers\n[1/3] [desk] › p/a.spec.js:2:26 › sum › adds\n  ✓  1 [desk] › p/a.spec.js:2:26 › sum › adds (3ms)\n  2 passed (3.2s)"],
    ["pytest", "collected 5 items\ncollecting ... collected 1 item\ntest_a.py ....                         [100%]\n.....                                  [100%]\ntest_a.py::test_x PASSED               [ 20%]\n==== 5 passed in 65.32s (0:01:05) ===="],
    ["unittest", "test_x (test_a.T) ... ok\n...\nRan 5 tests in 0.001s"],
    ["go", "=== RUN   TestX\n--- PASS: TestX (0.00s)\nPASS\nok  \tex.com/m/c\t0.1s\n?   \tex.com/m/d\t[no test files]"],
    ["cargo", "running 2 tests\ntest tests::ok ... ok\ntest result: FAILED. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s"],
    ["Maven", "[INFO] Running x.BTest\n[INFO] Tests run: 2, Failures: 0, Errors: 0, Skipped: 0, Time elapsed: 0.071 s -- in x.BTest\n[INFO] \n[INFO] Compiling 4 source files with javac [debug]\n[INFO] Total time:  3.1 s\n[INFO] Finished at: 2027-01-02T03:04:05+01:00"],
    ["Gradle", "> Task :compileJava UP-TO-DATE\nATest > good() PASSED\n2 tests completed, 0 failed\n2 actionable tasks: 1 executed, 1 up-to-date"],
    ["RSpec", "3 examples, 0 failures"],
  ])("leaves out what %s says of the tests that passed", (_runner, output) => {
    expect(keptOf(output)).toEqual([]);
  });

  it("leaves the time in a line of vitest's shape that names no file", () => {
    expect(keptOf(" × render > page 212ms")).toEqual([["× render > page 212ms", 1]]);
  });

  it("leaves out what Maven says while it downloads, which it draws over itself", () => {
    const downloads = "Downloading from central: https://repo.maven.apache.org/a.pom\nProgress (1): 1.2/4.1 kB\rProgress (1): 4.1 kB    \r                    \rDownloaded from central: https://repo.maven.apache.org/a.pom (4.1 kB at 12 kB/s)\n[INFO] Downloaded from central: https://repo.maven.apache.org/a.jar\n";
    expect(keptOf(downloads)).toEqual([]);
  });

  it.each(["\r", "\r\n", "\v", "\f", "\u2028", "\u001b[2K\u001b[1G", "\u001b[1A"])("reads what is drawn over a tick or before one as a line of its own, after %j", (over) => {
    expect(keptOf(`✓ a.go${over}unformatted: f.go`)).toEqual([["unformatted: f.go", 1]]);
    expect(keptOf(`unformatted: f.go${over}✓ a.go`)).toEqual([["unformatted: f.go", 1]]);
    expect(of(`✓ a.go${over} FAIL  a.test.ts > adds`).tests).toEqual(["a.test.ts > adds"]);
    expect(of(`✓ a.go${over}unformatted: f.go`).lastLines).toEqual(["✓ a.go", "unformatted: f.go"]);
  });

  it.each<[string, string, [string, number][]]>([
    ["vitest", "      Tests  2 failed | 41 passed | 1 skipped (44)", [["Tests failed", 2], ["Tests skipped", 1]]],
    ["a heading of vitest's", "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 12 ⎯⎯⎯⎯⎯⎯⎯", [["Failed Tests", 12]]],
    ["a file of vitest's", " ❯ a.test.ts (3 tests | 2 failed) 12ms", [["❯ a.test.ts failed", 2]]],
    ["jest", "Test Suites: 2 failed, 3 total", [["Test Suites failed", 2]]],
    ["mocha", "  2 failing", [["failing", 2]]],
    ["node --test", "ℹ fail 2", [["fail", 2]]],
    ["pytest", "====== 3 failed, 1 passed, 2 xfailed in 0.02s ======", [["failed", 3], ["xfailed", 2]]],
    ["pytest -q", "3 failed, 1 passed in 0.02s", [["failed", 3]]],
    ["pytest's characters", "test_a.py ..F.Ex   [ 50%]", [["test_a.py F", 1], ["test_a.py E", 1], ["test_a.py x", 1]]],
    ["pytest's characters where some were skipped", "test_a.py .s.ss    [ 50%]", [["test_a.py s", 3]]],
    ["pytest, some of them skipped", "1 passed, 3 skipped in 0.02s", [["skipped", 3]]],
    ["a class of Maven's with a skipped test", "[WARNING] Tests run: 9, Failures: 0, Errors: 0, Skipped: 2, Time elapsed: 0.071 s -- in x.ATest", [["x.ATest Skipped", 2]]],
    ["unittest", "FAILED (failures=2, expected failures=1)", [["failures", 2], ["expected failures", 1]]],
    ["cargo", "test result: FAILED. 1 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s", [["failed", 2]]],
    ["Maven", "[ERROR] Tests run: 9, Failures: 2, Errors: 0, Skipped: 0", [["Failures", 2]]],
    ["a class of Maven's", "[ERROR] Tests run: 9, Failures: 2, Errors: 0, Skipped: 0, Time elapsed: 0.071 s <<< FAILURE! -- in x.ATest", [["x.ATest Failures", 2]]],
    ["Gradle", "9 tests completed, 2 failed", [["failed", 2]]],
    ["RSpec", "9 examples, 2 failures", [["failures", 2]]],
  ])("counts everything but what passed in a total of %s", (_runner, line, counted) => {
    expect(keptOf(line)).toEqual(counted);
  });

  it("is the same where only passed tests, frames, times and the directory differ", () => {
    const run = (directory: string, passed: number, line: number, ms: number) =>
      [`    at ${directory}/a.ts:${line}:3`, `    at ${directory}/a.ts:${line}:3`, `      Tests  1 failed | ${passed} passed (${passed + 1})`, ` ❯ a.test.ts (${passed} tests | 1 failed) ${ms}ms`, ...Array<string>(passed).fill("   ✓ x 1ms")].join("\n");
    expect(lines(run(HERE, 3, 7, 12))).toEqual(lines(run(BASE, 41, 90, 1300), BASE));
    expect([...(lines(run(HERE, 3, 7, 12)) ?? [])][0]).toEqual(["at a.ts", 2]);
  });

  it("tells two lines apart by what is beyond the part that is read", () => {
    const long = "x".repeat(5000);
    expect(lines(`${long}1`)).not.toEqual(lines(`${long}2`));
  });

  it("holds no half of a secret where a line, a name or what is shown is cut", () => {
    const secret = `ghp_${"a1B2".repeat(10)}`;
    for (const [at, after] of [[170, 0], [190, 0], [270, 0], [290, 0], [170, 400], [290, 400], [470, 400], [490, 400]]) {
      const line = `${"x".repeat(at)} ${secret} ${"y".repeat(after)}`;
      const failure = of(`${line}\n FAIL  a.test.ts > ${line}`);
      expect(scrub(JSON.stringify([...(failure.lines ?? []), failure.tests, failure.lastLines]))).not.toContain("ghp_");
    }
  });

  describe("with a private key in it", () => {
    const body = Array.from({ length: 24 }, (_, n) => `MIIEow${`${n}`.padStart(2, "0")}${"aB3/".repeat(14)}`);
    const key = ["-----BEGIN RSA PRIVATE KEY-----", ...body, "-----END RSA PRIVATE KEY-----"];
    const shownOf = (failure: ReturnType<typeof of>) => [...(failure.lines?.keys() ?? []), ...failure.tests, ...failure.lastLines].join("\n");

    it("holds no line of it, and still tells it from another", () => {
      const failure = of(["before", ...key, "after"].join("\n"));
      expect(shownOf(failure)).not.toContain("MIIEow");
      expect(failure.lastLines).toEqual(["before", "[redacted]", "after"]);
      expect([...(failure.lines?.keys() ?? [])]).toEqual(expect.arrayContaining(["before", "after"]));
      expect(failure.lines?.size).toBe(key.length + 2);
      expect(of(["before", ...key.slice(0, 9), `MIIEow${"c".repeat(50)}`, ...key.slice(10), "after"].join("\n")).lines).not.toEqual(failure.lines);
    });

    it("holds no line of one the suite was stopped in", () => {
      expect(shownOf(of(["before", ...key.slice(0, 9)].join("\n")))).not.toContain("MIIEow");
    });

    it("holds no half of one in the last lines of an output that is too long to compare", () => {
      const filler = `${"x".repeat(99)}\n`.repeat(51_000);
      for (const last of [[...key.slice(0, 9)], [...key, "after"]]) {
        const failure = of(filler + last.join("\n"));
        expect(failure.lines).toBeNull();
        expect(shownOf(failure)).not.toContain("MIIEow");
      }
    });
  });

  it("reads each line between the start of a terminal's title and what ends it", () => {
    expect(of(`✓ a\u001b]0;title\n FAIL  a.test.ts > adds\n\u0007`).tests).toEqual(["a.test.ts > adds"]);
    expect(keptOf("\u001b]0;title\u0007\u001b[31mred\u001b[39m \u001b]8;;http://x\u001b\\link\u001b]8;;\u001b\\")).toEqual([["red link", 1]]);
  });

  it("reads past a change of character set, and the one-byte form of a sequence", () => {
    expect(keptOf("\u001b(Bplain \u009b31mred\u009b39m")).toEqual([["plain red", 1]]);
  });

  it("names the tests of an output too long to compare, without the lines that would have to be cut", () => {
    const failure = of(`${"x".repeat(5_000_000)}\n FAIL  a.test.ts > adds\n FAIL  a.test.ts > ${"y".repeat(600)}`);
    expect(failure).toMatchObject({ lines: null, tests: ["a.test.ts > adds"] });
  });

  it("is kept for every test of a suite whose database is down, and not past the limit, where the tests still are", () => {
    const red = (count: number) => Array.from({ length: count }, (_, n) => ` FAIL  src/some/module.test.ts > does thing ${n}\nError: connect ECONNREFUSED ${n}\n    at run (src/a.ts:${n}:1)\n`).join("\n");
    expect(of(red(5000)).lines?.size).toBe(10_001);
    expect(of(red(17_000))).toMatchObject({ lines: null, fingerprint: "" });
    expect(of(red(17_000)).tests).toHaveLength(17_000);
    expect(of(`${"x".repeat(400)}\n`.repeat(13_000)).lines).toBeNull();
  });

  it("takes no longer over lines made to be slow than over ordinary ones", () => {
    const cpu = (line: string) => {
      const output = Array.from({ length: 2000 }, (_, n) => `${line}${n}`).join("\n");
      return Math.min(...[1, 2, 3].map(() => {
        const before = process.cpuUsage();
        of(output);
        return process.cpuUsage(before).user;
      }));
    };
    const ordinary = cpu("the quick brown fox ".repeat(50));
    for (const line of [" ".repeat(990), `[ERROR] a${" ".repeat(480)}x`, "a > ".repeat(250), "1 a: 1.1 (2, ".repeat(70), "✓".repeat(990), "\u001b]".repeat(490), "-----BEGIN A ".repeat(75)]) expect(cpu(line) / ordinary).toBeLessThan(4);
  }, 60_000);

  it.each(["sk-ant-", "-----BEGIN PRIVATE KEY-----", "\u001b]", "a://"])("takes a moment over one line of a great many `%s`", (part) => {
    const before = process.cpuUsage();
    of(part.repeat(350_000 / part.length));
    expect(process.cpuUsage(before).user / 1_000_000).toBeLessThan(3);
  }, 60_000);
});

describe("a program or a package that is not there", () => {
  it.each(["sh: vitest: command not found", "/bin/sh: vitest: command not found", "sh: 1: vitest: not found", "make: vitest: No such file or directory", 'npm error Missing script: "test"'])(
    "is read from %s",
    (line) => expect(commandNotFound(of(line))).toBe(true),
  );

  it("is read from the exit code, whatever was printed", () => {
    expect([126, 127, 1].map((code) => commandNotFound(suiteFailure({ code, stdout: " FAIL  a.test.ts > adds", stderr: "" }, [])))).toEqual([true, true, false]);
  });

  it("is not read from what a test printed about something else", () => {
    expect(commandNotFound(of(" FAIL  a.test.ts > adds\nsh: fixture: command not found"))).toBe(false);
    expect(commandNotFound(of("Error: user not found"))).toBe(false);
  });

  it("is a package by its name and not a file of the repository", () => {
    expect(packageNotFound(of("Error: Cannot find package 'vitest' imported from /x"))).toBe(true);
    expect(packageNotFound(of("Error: Cannot find module './nope.js' imported from /x"))).toBe(false);
  });
});
