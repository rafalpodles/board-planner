import { describe, expect, it } from "vitest";
import { testCasesIn } from "./test-cases.js";

const UNNAMED = "a test named by an expression";

describe("the tests a file holds", () => {
  it.each<[string, string, string[], number]>([
    ["a.test.ts", `it("a", () => {}); // it("gone", f)\n/* it("gone too", f) */ test('b', f);`, ["a", "b"], 0],
    ["a.test.ts", "it.each([[1, (2)]])(\"each %s\", f); test.each`a|b${1}`(\"table\", f);", ["each %s", "table", UNNAMED, UNNAMED], 0],
    ["a.test.ts", `it(name, f); foo.it("no"); /x/.test("no"); it.concurrent("c", f);`, ["c", UNNAMED], 0],
    ["a.test.ts", `it("reads https://x", f); it("globs src/**/*.ts", f); it("q\\"s", f);`, ["reads https://x", "globs src/**/*.ts", 'q\\"s'], 0],
    ["a.spec.jsx", `it.skip("s", f); describe.skip("d", f); xit("x", f); it.only("o", f); it("k", f);`, ["o", "k"], 4],
    ["test_a.py", `def test_a():\n  pass\n# def test_b():\n"""\ndef test_c():\n"""\nclass T:\n    async def test_d(self):\n        pytest.skip("x")`, ["test_a", "test_d"], 1],
    ["a_test.go", `func TestA(t *testing.T) { t.Run("sub", f) }\n// func TestB(t)\nfunc TestC(t *testing.T) { t.Skip("x") }`, ["TestA", "TestC", "sub"], 1],
    ["a.rs", `#[test]\nfn a() {}\n#[tokio::test]\n#[ignore]\nasync fn b() {}`, ["a", "b"], 1],
    ["ATest.java", `@Test\n void a() {}\n @Test @Disabled public void b() {}`, ["a", "b"], 1],
    ["ATests.cs", `[Fact]\npublic void A() {}\n[Fact(Skip = "x")]\npublic async Task B() {}`, ["A", "B"], 1],
    ["a_spec.rb", `  it "does x" do\n  xit "does y" do`, ["does x"], 1],
    ["ATest.php", `public function testA() {}\n#[Test]\npublic function b() { $this->markTestSkipped('x'); }\n// function testC() {}\nit('d', fn() => 1);`, ["testA", "b", "d"], 1],
    ["ATests.swift", `func testA() {}\n@Test func b() {}\n@Test(.disabled("x")) func c() {}\n// func testD() {}`, ["testA", "b", "c"], 1],
    ["a.test.ts", `xit.each([1])("a", f); fit("b", f); fdescribe("c", f); this.skip(); ctx.skip("why"); test.only("d", f);`, ["d"], 6],
    ["a_spec.rb", `  it "a" do\n    skip "later"\n  end\n  it "b", skip: true do\n  it "c" do\n    skip\n  pending("x")`, ["a", "b", "c"], 4],
    ["ATest.php", `it('a', fn() => 1)->skip();`, ["a"], 1],
    ["a_test.exs", `  test "a", %{} do\n  @tag :skip\n  test "b" do\n  # test "c" do`, ["a", "b"], 1],
    ["a_test.dart", `test('a', () {});\ntestWidgets("b", (t) async {}, skip: true);\n// test('c', f);`, ["a", "b"], 1],
    ["a_test.cc", `TEST(Suite, A) {}\nTEST_F(Suite, DISABLED_B) {}\nTEST_CASE("c") {}\n// TEST(Suite, D) {}`, ["A", "c"], 1],
    ["a.test.ts", `it.failing("a", f); it("b", { fails: true }, f); it("c", { skip: !process.env.CI }, f); it("d", { skip: false }, f);`, ["a", "b", "c", "d"], 3],
    ["a.test.ts", `it("a", ({ skip }) => { skip(); }); it.each([])("b", f); it.each([1])("c", f); list.skip(3);`, ["a", "b", "c", UNNAMED, UNNAMED], 2],
    ["test_a.py", `pytestmark = [pytest.mark.skipif(True, reason="x")]\nnp = pytest.importorskip("np")\ndef test_a(): pass`, ["test_a"], 2],
    ["a_test.go", `//go:build ignore\n\npackage a\n// go on\nfunc TestA(t *testing.T) {}`, ["TestA"], 1],
    ["ATest.java", `@Test(enabled = false)\n public void a() {}`, ["a"], 1],
    ["ATests.swift", `func testA() throws { try XCTSkipIf(true); try XCTSkipUnless(false) }`, ["testA"], 2],
    ["a.test.ts", `it.each([["a;b"], ["c"]])("x", f); it<Ctx>("y", f); test.for<[a: string]>(rows)("z", f); it < 3 && (a > (b));`, ["y", "z", UNNAMED, UNNAMED], 0],
    ["a.test.ts", `xdescribe(Foo, () => {}); fdescribe(Foo.name, f); ctx.skip(!process.env.DB, "no db"); t.skip(reason);`, [], 4],
    ["a_spec.rb", `xdescribe Foo do\nfdescribe(Foo::Bar) do\n  it "a" do`, ["a"], 2],
  ])("in %s are %j", (path, text, names, turnedOff) => {
    const found = testCasesIn(path, text);
    expect(found?.names.slice().sort()).toEqual(names.slice().sort());
    expect(found?.turnedOff).toBe(turnedOff);
  });

  it.each<[string, string]>([
    ["a.test.ts", `add({ todo: "Buy milk" }); expect(list({ skip: true, only: "a" })).toEqual([{ skip: !x }]); const o = { fails: true };`],
    ["a.test.ts", `it("reads", () => { load({ skip: true }); }); it("adds", async () => { await add("milk", { todo: "x" }); });`],
    ["a.test.ts", `it("a", { timeout: 5 }, () => run({ only: true })); it("b", { skip: false }, f); it("c", { retry: 2, todo: false }, f);`],
    ["a.test.ts", `expect(fit(box)).toBe(1); fit (a, b); function fit(x) {} fdescribe(x); xit(1);`],
    ["a.test.ts", `skip(); skip(2)(list); list.skip(); this.skip(10); context.skip(page); const { skip } = query;`],
    ["a.test.ts", `_.each([]); items.each([]); it.each([1])("a", f);`],
    ["test_a.py", `bookmark.skip(1)\nself.mark.skip_all()\nparser.skip("x")\nimportorskip = 1`],
    ["a_test.go", `// go:build is a comment here\nr.Skip(3)\n//go:generate x\n`],
    ["ATest.java", `boolean enabled = false;\n@Test void a() { config.enabled = false; }\n@IgnoreExtraProperties class B {}`],
    ["ATests.cs", `var page = new Page { Skip = "x" };\n[Fact] public void A() { q.Skip = 3; }`],
    ["a_spec.rb", `skip = 3\nfit model\npending_orders\nquery(skip: true)\nit "a" do`],
    ["ATest.php", `$query->skip(10)->get();`],
    ["ATests.swift", `view.disabled(true)\n@Test func a() {}`],
    ["a_test.dart", `query(skip: true, take: 'x');`],
    ["a_test.exs", `@tag :slow\nskip(stream)`],
    ["a_test.cc", `if (FLAG_DISABLED) {}\nstream.skip(3);`],
    ["a.rs", `#[test]\nfn a() { iter.skip(1); ignore(x); }`],
  ])("are not turned off by ordinary code in %s: %s", (path, text) => {
    expect(testCasesIn(path, text)?.turnedOff).toBe(0);
  });

  it("are not guessed at in a language this does not read", () => {
    expect(testCasesIn("tests/a.bats", '@test "x" {')).toBeNull();
  });

  it.each([
    ["A.java", "@Test "], ["a.rs", "#[test]"], ["a.rs", "#[test("], ["a.php", "it('"], ["a.ts", "it('a', {"], ["a.ts", "it('a', ({"], ["a.ts", "it.each(["], ["a.ts", "it.a"], ["a.ts", "fit.a"], ["a.ts", " "], ["A.java", "@Test("], ["A.swift", "@Test "], ["A.cs", "[Fact "], ["a_spec.rb", "it , "], ["a_test.dart", "} "], ["a_test.go", "//go:build"],
  ])("are read in processor time that grows with the length of a %s made of %j", { timeout: 120_000, retry: 2 }, (path, piece) => {
    const msFor = (length: number) => {
      const text = piece.repeat(Math.ceil(length / piece.length));
      const from = process.cpuUsage();
      testCasesIn(path, text);
      const { user, system } = process.cpuUsage(from);
      return (user + system) / 1000;
    };
    const short = msFor(75_000);
    // Four times as long: 4 times the work, or 16 for a reader that starts over at every beginning
    expect(msFor(300_000)).toBeLessThan(Math.max(250, 10 * short));
  });
});
