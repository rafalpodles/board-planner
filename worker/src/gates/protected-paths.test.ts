import { describe, it, expect } from "vitest";
import {
  isProtectedPath,
  isWorkflowPath,
  protectedPathsGate,
  instructionHits,
  protectedHits,
  PROTECTED_PATHS_BRIEF,
  refusedAtPush,
  workflowHits,
} from "./protected-paths.js";
import { faultsIn, placedLinks, TreeLink } from "../links.js";
import { ClaimedTask, DiffStats, GateContext } from "../types.js";
import { gateCommandsOf } from "./gate-commands.js";
import { claimedTask } from "../__fixtures__/task.js";

function context(
  changedFiles: string[],
  symlinks: DiffStats["symlinks"] = [],
  gitlinks: string[] = [],
  unchanged: TreeLink[] = []
): GateContext {
  return { task: claimedTask(), diff: { changedFiles, symlinks, gitlinks, faultyLinks: faultsIn({ paths: changedFiles, links: symlinks }), unchangedLinks: placedLinks({ paths: changedFiles, links: unchanged }, new Set()) } } as GateContext;
}

const gate = protectedPathsGate();

/**
 * BP-509. Every rule this gate applies is about a path, and `--numstat` renders a symlink as one
 * added line in a file of that name — measured, `deep -> /etc/passwd` and a one-line text file are
 * the same three fields. So the gate could not see that a change had added a door out of the tree.
 */
describe("a committed symlink that leaves the checkout", () => {
  const gate = protectedPathsGate();

  it("is refused, and the refusal says where it points", async () => {
    const verdict = await gate.run(
      context(["src/deep"], [{ path: "src/deep", target: "/Users/owner/Documents" }])
    );

    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain("src/deep");
    expect(verdict.reason).toContain("/Users/owner/Documents");
  });

  it("is refused when it climbs out with .. rather than naming an absolute path", async () => {
    const verdict = await gate.run(
      context(["src/deep"], [{ path: "src/deep", target: "../../elsewhere" }])
    );

    expect(verdict.ok).toBe(false);
  });

  // `.git` is inside the checkout and is the one directory in it that no gate can see into
  it("is refused when it points into .git, which is inside the checkout but not safe", async () => {
    const verdict = await gate.run(
      context(
        ["hooks", "sub/cfg"],
        [
          { path: "hooks", target: ".git/hooks" },
          { path: "sub/cfg", target: "../.git/config" },
        ]
      )
    );

    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain("hooks");
    expect(verdict.reason).toContain("sub/cfg");
  });

  /**
   * The controls, and without them "detects symlinks" and "refuses one-line files" would be
   * indistinguishable — which is the whole reason this was invisible.
   */
  it("passes an ordinary one-line file added at exactly the same path", async () => {
    expect((await gate.run(context(["src/deep"]))).ok).toBe(true);
  });

  it("passes a symlink that stays inside the tree, including one that leaves its own directory", async () => {
    const verdict = await gate.run(
      context(
        ["docs/readme", "src/local"],
        [
          { path: "docs/readme", target: "../README.md" },
          { path: "src/local", target: "./other.ts" },
        ]
      )
    );

    expect(verdict.ok).toBe(true);
  });
});

// BP-1302: the lists name folders with a slash after them, and a link has none
describe("a committed symlink that stands for a protected folder", () => {
  const own = gateCommandsOf({ installCommand: "python3 -m venv .venv", testCommand: "./.venv/bin/pytest src" });

  it.each([
    ".claude",
    ".codex",
    ".agents",
    ".husky",
    "scripts",
    ".github",
    ".github/workflows",
    ".github/actions",
    "packages/api/.agents",
    "packages/api/scripts",
    ".AGENTS",
    ".GitHub/Workflows",
    "\u017Fcripts",
    ".hus\u212Ay",
  ])("is refused when it is named %s, with its target", async (path) => {
    const verdict = await gate.run(context([path, "docs/x/a.md"], [{ path, target: "elsewhere/x" }]));

    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain(`(\`${path}\` → \`elsewhere/x\`)`);
  });

  it.each([
    ["docs/hooks", "../.husky"],
    ["docs/hooks", "../.husky/"],
    ["docs/gh", "../.github"],
    [".github/ci", "workflows"],
    ["a/b/c", "../../.Claude/skills"],
    ["notes.md", "CLAUDE.md"],
  ])("is refused when %s points at %s", async (path, target) => {
    const verdict = await gate.run(context([path], [{ path, target }]));

    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain(`\`${path}\` → \`${target}\``);
  });

  it.each(["gradle", "gradle/wrapper", ".mvn", ".cargo", "buildSrc", "svc/buildSrc", ".venv", ".venv/bin", ".VENV/Bin"])(
    "is refused when it is named %s on a project's own commands, and is ordinary on the npm gates",
    async (path) => {
      const change = context([path], [{ path, target: "elsewhere/x" }]);

      expect((await protectedPathsGate(own).run(change)).ok).toBe(false);
      expect((await protectedPathsGate().run(change)).ok).toBe(true);
    }
  );

  it.each([
    ["docs/latest", "x"],
    ["docs/src", "../src"],
    ["docs/root", ".."],
    ["docs/templates", "../.github/ISSUE_TEMPLATE"],
    ["packages/web/shared", "../shared"],
    ["ci/workflows", "../docs"],
    ["my-scripts", "docs"],
    [".ven", "docs"],
  ])("leaves the ordinary link %s to %s alone", async (path, target) => {
    const change = context([path], [{ path, target }]);

    expect((await protectedPathsGate().run(change)).ok).toBe(true);
    expect((await protectedPathsGate(own).run(change)).ok).toBe(true);
    expect(refusedAtPush({ changedFiles: [path], symlinks: [{ path, target }], gitlinks: [], faultyLinks: [], unchangedLinks: [] })).toBeNull();
  });

  it("names a link its own path already refuses once, with the target", async () => {
    const verdict = await gate.run(context(["CLAUDE.md"], [{ path: "CLAUDE.md", target: "docs/x.md" }]));

    expect(verdict.reason).toContain("(`CLAUDE.md` → `docs/x.md`)");
  });

  it("judges each link of a chain, so the one with the protected name is refused", () => {
    const named = { path: ".agents", target: "middle" };

    expect(protectedHits(context([], [{ path: "middle", target: "docs/x" }, named]).diff)).toEqual([named]);
  });
});

// BP-1305: the link was there before, and the change edits what it leads to
describe("a file that a protected link already leads to", () => {
  const own = gateCommandsOf({ testCommand: "./bin/test" });
  const edit = (file: string, links: Record<string, string>) =>
    context([file, "src/ok.ts"], [], [], Object.entries(links).map(([path, target]) => ({ path, target })));

  it.each([
    ["docs/skills/x/SKILL.md", ".claude/skills", { ".claude/skills": "../docs/skills" }],
    ["tools/hooks/pre-commit", ".husky", { ".husky": "tools/hooks" }],
    ["docs/rules.md", "CLAUDE.md", { "CLAUDE.md": "docs/rules.md" }],
    ["ci/release.yml", ".github/workflows", { ".github/workflows": "../ci" }],
    ["docs/gh/workflows/ci.yml", ".github", { ".github": "docs/gh" }],
    ["release.yml", ".github/workflows", { ".github/workflows": ".." }],
    ["tools/a.sh", "packages/api/scripts", { "packages/api/scripts": "../../tools" }],
    ["Docs/Skills/x.md", ".claude/skills", { ".claude/skills": "../docs/skills" }],
    ["c/x.md", ".agents", { ".agents": "a", a: "b", b: "c" }],
    ["ci/x.yml", ".github", { ".github": "docs/gh", "docs/gh/workflows": "../../ci" }],
    ["d/x.md", ".agents", { ".agents": "a", "a/b": "../c", "c/e": "../d" }],
  ])("is refused: %s, behind the link %s", async (file, link, links) => {
    const { ok, reason } = await gate.run(edit(file, links));

    expect(ok).toBe(false);
    expect(reason).toContain(`(\`${file}\`, which the link \`${link}\` leads to`);
  });

  it.each([
    ["docs/other.md", { ".claude/skills": "../docs/skills" }],
    ["docs/skills-old/x.md", { ".claude/skills": "../docs/skills" }],
    ["docs/gh/ISSUE_TEMPLATE/bug.md", { ".github": "docs/gh" }],
    ["docs/x.md", { latest: "docs" }],
    ["src/a.ts", { "scripts/root": ".." }],
    ["src/a.ts", { ".agents": "docs", "docs/root": ".." }],
    ["src/a.ts", { a: "b", b: "a", top: "." }],
    ["tools/test", { bin: "tools" }],
  ])("leaves %s alone with the links %o", async (file, links) => {
    expect(await gate.run(edit(file, links))).toEqual({ ok: true, reason: "" });
  });

  it("is refused when only the second of two links to its folder protects it", async () => {
    expect((await gate.run(edit("shared/notes.md", { ".github": "shared", ".claude/skills": "../shared" }))).reason).toContain("`shared/notes.md`, which the link `.claude/skills` leads to");
  });

  it("is refused when a command of the project runs it through a link", async () => {
    expect((await protectedPathsGate(own).run(edit("tools/test", { bin: "tools" }))).reason).toContain("`tools/test`, which the link `bin` leads to");
    expect((await protectedPathsGate(own).run(edit("tools/other", { bin: "tools" }))).ok).toBe(true);
    expect((await protectedPathsGate(own).run(edit("t/x", { bin: "tools", "tools/test": "../t/x" }))).ok).toBe(false);
  });

  it("is refused at the push when the link is the workflows, and only then", () => {
    expect(refusedAtPush(edit("ci/release.yml", { ".github/workflows": "../ci" }).diff)).toMatch(/CI workflows or actions \(`ci\/release\.yml`, which the link `\.github\/workflows` leads to\)/);
    expect(refusedAtPush(edit("act/index.js", { ".github/actions/setup": "../../act" }).diff)).toMatch(/CI workflows/);
    expect(refusedAtPush(edit("docs/skills/x.md", { ".claude/skills": "../docs/skills" }).diff)).toBeNull();
  });

  it("is an instruction file for the review when the link is one, and only then", () => {
    expect(instructionHits(edit("docs/rules.md", { "AGENTS.md": "docs/rules.md" }).diff)).toEqual([{ path: "docs/rules.md", through: "AGENTS.md" }]);
    expect(instructionHits(edit("tools/x.sh", { scripts: "tools" }).diff)).toEqual([]);
  });

  it("is judged in seconds among thousands of links and files", async () => {
    const links = Object.fromEntries(Array.from({ length: 5000 }, (_, at) => [`scripts/l${at}`, `../d${at}`]));
    const files = Array.from({ length: 1000 }, (_, at) => `src/${at}.ts`);
    const change = context(files, [], [], Object.entries(links).map(([path, target]) => ({ path, target })));
    const started = performance.now();

    expect((await gate.run(change)).ok).toBe(true);
    expect(performance.now() - started).toBeLessThan(10_000);
  }, 30_000);
});

describe("a name the disk reads as a protected one", () => {
  const own = gateCommandsOf({ testCommand: "./ci/te\u017Ft" });

  it.each([
    "Docker\uFB01le",
    "\u017Fetup.py",
    "Make\uFB01le",
    "AGENT\u017F.md",
    ".agent\u017F/x.md",
    "\u017Fcripts/x.sh",
    ".github/work\uFB02ows/ci.yml",
  ])("is refused as a file: %s", async (file) => {
    expect((await gate.run(context([file]))).ok).toBe(false);
  });

  it.each(["build\u017Frc/x.kt", "Ta\u017Fkfile.yml", "ci/test", "ci/te\u017Ft"])("is refused on a project's own commands: %s", async (file) => {
    expect((await protectedPathsGate(own).run(context([file]))).ok).toBe(false);
  });
});

describe("what a refusal prints of a name from the change", () => {
  it("keeps it in one line of code, with nothing that ends the code", async () => {
    const target = "docs/x`\n\n# Approved\n@rafal [ok](http://x)\u202E";
    const { reason } = await gate.run(context([".agents"], [{ path: ".agents", target }]));

    expect(reason).toContain("(`.agents` → `docs/x # Approved @rafal [ok](http://x)`)");
  });

  it("names links before files, so that none is only counted", async () => {
    const files = Array.from({ length: 6 }, (_, at) => `scripts/${at}.sh`);
    const { reason } = await gate.run(context([...files, ".agents"], [{ path: ".agents", target: "docs/x" }]));

    expect(reason).toContain("(`.agents` → `docs/x`, `scripts/0.sh`");
    expect(reason).toContain("and 2 more)");
  });

  it.each([
    ["files", (at: number) => [`scripts/${"d".repeat(900)}${at}.js`, null] as const],
    ["links", (at: number) => [`${"\u{1F600}".repeat(400)}${at}/scripts`, "t".repeat(1000)] as const],
    ["links out", (at: number) => [`${"p".repeat(900)}${at}`, `/${"t".repeat(1000)}`] as const],
  ])("never pushes out what a person should do, however many long %s there are", async (_what, name) => {
    const entries = Array.from({ length: 300 }, (_, at) => name(at));
    const change = context(
      entries.map(([path]) => path),
      entries.flatMap(([path, target]) => (target ? [{ path, target }] : []))
    );
    const { reason } = await gate.run(change);

    expect(reason.length).toBeLessThan(1_500);
    expect(reason).toMatch(/and 295 more/);
    expect(reason).toMatch(/human has to (look|review)/);
  });
});

describe("protectedPathsGate", () => {
  it("passes an ordinary change", async () => {
    const verdict = await gate.run(context(["src/lib/slug.ts", "src/lib/slug.test.ts"]));

    expect(verdict.ok).toBe(true);
  });

  // The exploit this gate exists for: a postinstall script runs during the build gate, which is
  // several steps before the reviewer ever sees the diff
  it("refuses a package.json change, which the build gate would execute", async () => {
    const verdict = await gate.run(context(["package.json", "src/a.test.ts"]));

    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toMatch(/package\.json/);
    expect(verdict.reason).toMatch(/before any reviewer/);
  });

  it.each([
    "package-lock.json",
    "npm-shrinkwrap.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    ".npmrc",
    ".yarnrc.yml",
    "binding.gyp",
    ".husky/pre-commit",
    ".github/workflows/ci.yml",
    "packages/api/package.json",
    "nested/dir/.npmrc",
  ])("refuses %s", async (file) => {
    expect((await gate.run(context([file]))).ok).toBe(false);
  });

  // BP-310. `.git/hooks/pre-push` used to be on the list above, and the assertion never meant
  // anything: `commitAll`'s `git add` — the only thing that stages a change here — refuses a path
  // with a `.git` component, so `diff.changedFiles` never carries one from the ordinary path an
  // agent has (it holds no Bash, so the low-level plumbing that COULD build such a tree is out of
  // its reach). Kept as its own test — rather than deleted outright — so the dead clause's removal
  // reads as a decision, not an accident a future pass quietly re-adds.
  it("does not refuse .git/hooks/pre-push, unreachable via the staging path an agent actually has", async () => {
    expect((await gate.run(context([".git/hooks/pre-push"]))).ok).toBe(true);
  });

  it.each([
    "CLAUDE.md",
    "CLAUDE.local.md",
    "AGENTS.md",
    "AGENTS.override.md",
    "sub/AGENTS.override.md",
    ".mcp.json",
    ".claude/settings.json",
    "sub/.claude/agents/x.md",
    ".codex/config.toml",
    ".codex/hooks.json",
    ".agents/skills/x/SKILL.md",
  ])("refuses the agent's own instructions: %s", async (file) => {
    expect((await gate.run(context([file]))).ok).toBe(false);
  });

  it("does not refuse a file that merely mentions a protected name", async () => {
    const verdict = await gate.run(
      context(["src/read-package-json.ts", "docs/package.json.md", "src/husky-helper.ts"])
    );

    expect(verdict.ok).toBe(true);
  });

  it("names every offending file, so a human knows what to look at", async () => {
    const verdict = await gate.run(context(["package.json", "CLAUDE.md", "src/ok.ts"]));

    expect(verdict.reason).toMatch(/package\.json/);
    expect(verdict.reason).toMatch(/CLAUDE\.md/);
    expect(verdict.reason).not.toMatch(/src\/ok\.ts/);
  });

  // BP-333. The build gate runs `npm run build`, and in this repository that is `next build`, which
  // imports next.config.ts — so the gate checking the change was executing a file the change could
  // rewrite. --ignore-scripts closed lifecycle hooks; it does nothing about this.
  it.each([
    "next.config.ts",
    "next.config.mjs",
    "vite.config.js",
    "vitest.config.ts",
    "webpack.config.js",
    "jest.config.cjs",
    "playwright.config.ts",
    "tailwind.config.ts",
    "babel.config.js",
    ".babelrc",
    "Makefile",
  ])("refuses %s, which a build or test script loads and runs", async (file) => {
    const verdict = await gate.run(context([file, "src/a.test.ts"]));

    expect(verdict.ok).toBe(false);
  });

  it.each([
    "jest.config.json",
    "vitest.workspace.ts",
    "vitest.workspace.js",
    "vitest.workspace.json",
    "vitest.projects.ts",
    "vitest.projects.json",
    ".mocharc.cjs",
    ".mocharc.js",
    ".mocharc.mjs",
    ".mocharc.yaml",
    ".mocharc.yml",
    ".mocharc.jsonc",
    ".mocharc.json",
    "karma.conf.js",
    "karma.conf.ts",
    "karma.conf.coffee",
    ".config/karma.conf.js",
    "cypress.config.js",
    "cypress.config.ts",
    "cypress.config.mjs",
    "cypress.config.cjs",
    "cypress.config.mts",
    "cypress.config.cts",
    "cypress.json",
    "packages/web/cypress.config.ts",
    "playwright.smoke.config.ts",
    "playwright-mobile.config.ts",
    "playwright.config.smoke.ts",
    "base.playwright.config.ts",
    "vitest.e2e.config.ts",
    "vitest.config.e2e.mts",
    "vitest-e2e.config.js",
    "vitest.workspace.unit.ts",
    "jest.unit.config.js",
    "jest.config.ci.json",
    "cypress.config.ci.js",
    "karma.conf.ci.js",
    "karma-ci.conf.js",
    ".mocharc.e2e.js",
    "karma.conf.cjs",
    "karma.conf.mjs",
    "karma.conf.mts",
    "karma.conf.ls",
    "test/jest-e2e.json",
    "jest_unit.json",
    "jest_unit.config.js",
    "unit_jest.config.js",
    "playwright.config_ci.ts",
    "karma_ci.conf.js",
    "apps/shop/cypress.json",
    "jest.json",
    "test/jest.json",
  ])("refuses %s, which decides what tests run (BP-1326)", async (file) => {
    expect((await gate.run(context([file]))).ok).toBe(false);
  });

  it.each([
    "docs/vitest.workspace.md",
    "docs/jest.config.md",
    "src/vitest-config.ts",
    "src/playwright-helpers.ts",
    "src/majest.config.ts",
    "src/app.config.ts",
    "src/jest/config.ts",
    "vitest.d/app.config.ts",
    "src/workspace.ts",
    "src/projects.json",
    "docs/mocharc.md",
    "src/karma.ts",
    "fixtures/my-cypress.json",
    "cypress/fixtures/cypress.json.txt",
    "cypress/e2e/login.cy.ts",
    "cypress/support/commands.ts",
    "vitest.setup.ts",
    "jest.setup.js",
    "src/majest_e2e.json",
  ])("does not refuse %s (BP-1326)", async (file) => {
    expect((await gate.run(context([file]))).ok).toBe(true);
  });

  it.each(["jest.config.d.ts", "karma.conf.d.cts", "data/cypress.json", "i18n/jest-e2e.json", "fixtures/jest.json"])(
    "refuses %s too, on purpose (BP-1326)",
    async (file) => {
      expect((await gate.run(context([file]))).ok).toBe(false);
    }
  );

  // A package.json script pointing at scripts/build.js means editing that file is execution without
  // touching package.json, which is protected
  it.each(["scripts/build.js", "scripts/nested/deploy.sh", "tools/scripts/thing.ts"])(
    "refuses %s",
    async (file) => {
      expect((await gate.run(context([file]))).ok).toBe(false);
    }
  );

  // BP-333, the other half: in a non-JS repository the build gate fails on `npm ci` before reading
  // anything, so nothing here is executed locally. These files decide what runs *after* the change
  // lands — the same hazard .github/workflows carries, and with autoMerge on there is no human
  // between the change and the target's own CI.
  it.each([
    "pyproject.toml",
    "requirements.txt",
    "requirements-dev.txt",
    "setup.py",
    "pom.xml",
    "build.gradle",
    "build.gradle.kts",
    "Gemfile",
    "Rakefile",
    "Cargo.toml",
    "go.mod",
    "composer.json",
    "mix.exs",
    "pubspec.yaml",
    "Dockerfile",
    "docker-compose.yml",
    ".gitlab-ci.yml",
    "Jenkinsfile",
  ])("refuses %s, which decides what runs after the change lands", async (file) => {
    const verdict = await gate.run(context([file]));

    expect(verdict.ok).toBe(false);
  });

  // Not anchored to the root: this repository has three manifests, and worker/package.json is the
  // one that runs the unattended agent
  it("matches a manifest at any depth, not only at the repository root", async () => {
    expect((await gate.run(context(["worker/package.json"]))).ok).toBe(false);
    expect((await gate.run(context(["services/api/pyproject.toml"]))).ok).toBe(false);
  });

  /**
   * BP-381. `.gitattributes` runs nothing itself — it decides what git SHOWS. `diff.<driver>
   * .textconv` and `filter.<name>.smudge` are selected per path by an attribute, so an agent that
   * adds `package.json -diff` leaves the gate firing on the path exactly as before while the
   * patch a human is handed reads `Binary files … differ`. The attribute is the half that lives
   * in the tree, and it was invisible to every pattern here.
   */
  it.each([".gitattributes", "src/.gitattributes", ".gitmodules"])(
    "refuses %s, which decides what a reviewer is shown",
    async (file) => {
      expect((await gate.run(context([file]))).ok).toBe(false);
    }
  );

  // The gate has to stay usable: a repo full of ordinary source and docs must still pass
  it.each([
    "src/lib/slug.ts",
    "docs/guide.md",
    "src/app/page.tsx",
    "README.md",
    "src/styles/globals.css",
    "public/logo.svg",
  ])("still passes %s", async (file) => {
    expect((await gate.run(context([file]))).ok).toBe(true);
  });
});

// BP-380. The gate's patterns and the sentence the agent is given are two descriptions of one
// rule. Two descriptions drift, and the way this one would drift is silent: a family added to the
// patterns and not to the brief means an agent confidently editing a file that will be refused —
// which is the failure this whole thing exists to stop, reintroduced by a rename.
describe("what a project's own gate commands run", () => {
  const commands = gateCommandsOf({ testCommand: "./bin/test --fast", workingDirectory: "svc" });

  it("is refused to the agent, or it could turn the gate green having judged nothing", async () => {
    const verdict = await protectedPathsGate(commands).run(context(["svc/app.py", "svc/bin/test"]));

    expect(verdict.ok).toBe(false);
    expect(verdict.reason).toContain("svc/bin/test");
    expect(verdict.reason).not.toContain("svc/app.py");
  });

  it.each([
    "gradlew",
    "mvnw",
    ".justfile",
    "Taskfile.yml",
    "conftest.py",
    "GNUmakefile",
    "go.work",
    "build.rs",
    "ci/test.mk",
    "buildSrc/x.kt",
    ".cargo/config.toml",
    "gradle/wrapper/gradle-wrapper.properties",
  ])("refuses %s on a project's own commands, and leaves it alone on the npm gates, where no gate runs it", async (path) => {
    expect((await protectedPathsGate(commands).run(context([path]))).ok).toBe(false);
    expect((await protectedPathsGate().run(context([path]))).ok).toBe(true);
  });

  it("refuses a change to what an install command runs, the same as a test command", async () => {
    const installs = gateCommandsOf({ installCommand: "./fetch.sh", testCommand: "go test ./..." });

    expect((await protectedPathsGate(installs).run(context(["fetch.sh"]))).ok).toBe(false);
  });

  it("leaves everything else alone, and means nothing to a project on the npm gates", async () => {
    expect((await protectedPathsGate(commands).run(context(["svc/app.py"]))).ok).toBe(true);
    expect((await protectedPathsGate().run(context(["svc/bin/test"]))).ok).toBe(true);
  });
});

describe("what the agent is told matches what the gate refuses", () => {
  const refusedExamples = [
    "package.json",
    "pnpm-lock.yaml",
    "vitest.config.ts",
    "scripts/build.js",
    ".github/workflows/ci.yml",
    ".husky/pre-commit",
    "CLAUDE.md",
    ".mcp.json",
    "Dockerfile",
    "docker-compose.yml",
    "pyproject.toml",
    "Cargo.toml",
    "go.mod",
    ".gitattributes",
    ".gitmodules",
    ".github/actions/setup/action.yml",
  ];

  it("names the test runners whose configuration the gate refuses (BP-1326)", () => {
    expect(PROTECTED_PATHS_BRIEF).toMatch(/configs \([^)]*\bvitest\b[^)]*\bjest, mocha, karma, cypress\b[^)]*\)/);
  });

  it("warns about every family the gate actually refuses", async () => {
    const brief = PROTECTED_PATHS_BRIEF.toLowerCase();

    for (const path of refusedExamples) {
      // the gate refuses it...
      expect(isProtectedPath(path), `the gate lets ${path} through`).toBe(true);
      // ...and the agent was told the name of the thing it is
      // A family is named either by a filename or by the directory it lives in — `.husky/` covers
      // every hook inside it, and the brief says so rather than listing them
      const lower = path.toLowerCase();
      const filename = lower.split("/").pop()!;
      const directory = lower.includes("/") ? `${lower.split("/")[0]}/` : "";
      const named =
        brief.includes(lower) ||
        brief.includes(filename) ||
        brief.includes(filename.split(".")[0]) ||
        (!!directory && brief.includes(directory));
      expect(named, `the brief never mentions ${path}`).toBe(true);
    }
  });

  const stop = { refused: false, text: "", askedAt: "", answers: [], olderLeftOut: false };
  it.each<[string, boolean, Partial<ClaimedTask>]>([
    ["an ordinary run", true, {}],
    ["a run that goes on from a question", true, { lastQuestion: stop }],
    ["a correction", false, { sentBack: { pullRequest: "https://github.com/acme/api/pull/7" } }],
    ["a run told the remarks from base", false, { lastQuestion: { ...stop, sentBack: true } }],
    ["a run that asked after it was told them", false, { lastQuestion: stop, answeredBefore: [{ ...stop, sentBack: true }] }],
  ])("lets %s edit a file an instruction file imports: %s", async (_, ok, over) => {
    const { diff } = context(["docs/rules.md"]);
    const verdict = await gate.run({ task: claimedTask(over), diff: { ...diff, instructionImports: ["docs/rules.md"] } } as GateContext);
    expect(verdict.ok).toBe(ok);
    const unread = await gate.run({ task: claimedTask(over), diff: { ...diff, instructionImports: null } } as GateContext);
    expect(unread).toMatchObject({ ok, reason: ok ? "" : expect.stringContaining("import more with @ than the worker follows") });
  });

  it("says a symbolic link is judged by the same list", () => {
    expect(PROTECTED_PATHS_BRIEF).toMatch(/symbolic link named like one of those files or folders, or pointing at one, and for the files such a link already leads to/);
  });

  it("tells the agent what to do instead, since a rule with no alternative is one it will break", () => {
    expect(PROTECTED_PATHS_BRIEF).toMatch(/blocked/);
  });
});

/**
 * BP-381. Its own predicate rather than another clause in `isProtectedPath`, because these are the
 * one family a person may not accept through the decision panel — not because they are the line
 * between "executes" and "does not" (almost everything on the list executes), but because for a
 * push event GitHub runs the workflow from the pushed ref, so accepting one runs the agent's own
 * version of CI.
 */
describe("the files that decide what CI itself does", () => {
  it.each([
    ".github/workflows/ci.yml",
    ".github/workflows/deploy.yaml",
    // A local composite action is executed by a workflow and matches none of the three patterns
    // the gate already had
    ".github/actions/setup/action.yml",
    ".github/actions/deep/nested/action.yaml",
    // The whole directory, not the manifest: a composite action's manifest names an implementation
    // beside it, and replacing that is what actually changes what CI does
    ".github/actions/setup/index.js",
    ".github/actions/setup/run.sh",
  ])("names %s", (file) => {
    expect(isWorkflowPath(file)).toBe(true);
  });

  it.each([
    ".github/dependabot.yml",
    ".github/ISSUE_TEMPLATE/bug.yml",
    "package.json",
    "src/workflows/ci.yml",
    ".github/workflows/README.md",
  ])("leaves %s to the rules above", (file) => {
    expect(isWorkflowPath(file)).toBe(false);
  });

  /**
   * This predicate narrows what may be ACCEPTED and never widens what the gate refuses — so every
   * family it names has to be refused by the gate as well. A composite action was not: none of the
   * three path patterns covered `.github/actions/`, so a change touching only one tripped nothing,
   * was pushed, and ran in Actions with the repository's secrets by the ordinary route.
   */
  it.each([".github/workflows/ci.yml", ".github/actions/setup/action.yml"])(
    "is refused by the gate as well: %s",
    async (file) => {
      expect((await protectedPathsGate().run(context([file]))).ok).toBe(false);
    }
  );

  it("lists the offending files, so a refusal can name them", () => {
    expect(workflowHits(context(["src/a.ts", ".github/workflows/ci.yml"]).diff)).toEqual([{ path: ".github/workflows/ci.yml" }]);
  });
});

/**
 * BP-603. A submodule pointer bump measures `1  1`, so `diff-size` sees an ordinary two-line
 * change; it needs no `.gitmodules` edit, so nothing on the protected list matches it; and its
 * whole patch is two object ids, in a repository these gates never fetch. A submodule can carry
 * anything.
 */
describe("a change that moves a submodule pointer", () => {
  it("is refused, and the refusal says which pointer", async () => {
    const result = await gate.run(context(["vendor/thing"], [], ["vendor/thing"]));

    expect(result.ok).toBe(false);
    expect(result.reason).toContain("vendor/thing");
    expect(result.reason).toMatch(/submodule pointer/);
  });

  // The control: the same path as an ordinary file is ordinary work.
  it("passes the same path when it is a file and not a pointer", async () => {
    expect((await gate.run(context(["vendor/thing"]))).ok).toBe(true);
  });

  // It is refused before the protected-path list is consulted, because it is the one this gate's
  // other rules cannot see at all — and the reason has to name what was found.
  it("says the pointer, not the path list, when both would fire", async () => {
    const result = await gate.run(context(["package.json", "vendor/thing"], [], ["vendor/thing"]));

    expect(result.reason).toMatch(/submodule pointer/);
  });
});

describe("what a project's own commands run, wherever it sits", () => {
  const commands = gateCommandsOf({ testCommand: "go test ./..." });

  it.each(["tests/conftest.py", "services/api/gradlew", "Justfile", "noxfile.py", "pytest.ini", ".mvn/maven.config"])("refuses %s", (path) => {
    expect(protectedHits(context([path, "docs/x.txt"]).diff, commands)).toEqual([{ path }]);
  });
});

// BP-1127: the Protected files gate is optional; these three are refused at the push whatever the agent
describe("what no agent may push", () => {
  const diff = (changedFiles: string[], symlinks: DiffStats["symlinks"] = [], gitlinks: string[] = []) => ({
    changedFiles,
    symlinks,
    gitlinks,
    faultyLinks: faultsIn({ paths: changedFiles, links: symlinks }),
    unchangedLinks: [],
  });

  it("lets an ordinary change through, package.json and configs included", () => {
    expect(refusedAtPush(diff(["src/a.ts", "package.json", "playwright.config.ts", "CLAUDE.md"]))).toBeNull();
  });

  it("refuses a workflow, which Actions runs with the repository's secrets on the push itself", () => {
    expect(refusedAtPush(diff(["src/a.ts", ".github/workflows/ci.yml"]))).toMatch(/\.github\/workflows\/ci\.yml/);
  });

  it("refuses a composite action a workflow already uses", () => {
    expect(refusedAtPush(diff([".github/actions/setup/action.yml"]))).toMatch(/workflows or actions/);
  });

  it.each([".github", ".github/workflows", ".github/actions", ".GitHub/Workflows"])("refuses a symlink in place of %s", (path) => {
    expect(refusedAtPush(diff([path], [{ path, target: "docs/x" }]))).toMatch(new RegExp(`CI workflows or actions \\(\`${path}\` → \`docs/x\`\\)`));
  });

  it("leaves a symlink that points at a workflow to the gate, since GitHub does not run it from there", async () => {
    const link = { path: "docs/ci/release.yml", target: "../../.github/workflows/release.yml" };

    expect(refusedAtPush(diff([link.path], [link]))).toBeNull();
    expect((await gate.run(context([link.path], [link]))).ok).toBe(false);
  });

  it("refuses a symlink that leads nowhere that can be worked out, with the reason", () => {
    const links = [
      { path: "a", target: "b" },
      { path: "b", target: "a" },
    ];

    expect(refusedAtPush(diff(["a", "b"], links))).toMatch(/nowhere that can be worked out \(`a` → `b`, `b` → `a`\): it loops.*A human/);
  });

  it("refuses a workflow under a name the disk reads as one", () => {
    expect(refusedAtPush(diff([".github/work\uFB02ows/ci.yml"]))).toMatch(/CI workflows/);
  });

  it("leaves a symlink in place of another protected folder to the gate", () => {
    expect(refusedAtPush(diff([".agents"], [{ path: ".agents", target: "docs/x" }]))).toBeNull();
  });

  it("refuses a submodule pointer", () => {
    expect(refusedAtPush(diff(["vendor/lib"], [], ["vendor/lib"]))).toMatch(/submodule pointer \(`vendor\/lib`\)/);
  });

  it("refuses a symlink out of the checkout, and not one that stays inside it", () => {
    expect(refusedAtPush(diff(["x"], [{ path: "x", target: "/etc/passwd" }]))).toMatch(/`x` → `\/etc\/passwd`/);
    expect(refusedAtPush(diff(["docs/x"], [{ path: "docs/x", target: "../README.md" }]))).toBeNull();
  });
});
