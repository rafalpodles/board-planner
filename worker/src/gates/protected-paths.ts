import { posix } from "node:path";

import { asOnDisk } from "../disk-name.js";
import { FaultyLink, readThroughLinks, TreeLink } from "../links.js";
import { wasSentBack } from "../sent-back.js";
import { DiffStats, Gate } from "../types.js";
import { GateCommands, holdsGateCommandFile, namedByGateCommand, NPM_GATES, usesOwnCommands } from "./gate-commands.js";

// The CLI loads these from its cwd as instructions and configuration, above any "untrusted data"
// boundary a prompt can draw
// The same rule in the words the agent gets, and deliberately in this file: a list of patterns the
// gate enforces and a sentence the agent is told are two descriptions of one rule, and two
// descriptions in two files drift. protected-paths.test.ts holds them together.
//
// It exists because the agent never knew. MP-71 was a task ABOUT the Dockerfile, so it edited the
// Dockerfile and lost a full run to a gate whose answer was decided before it started; MP-75 added
// a `test` script so its own tests could run, and lost one the same way. `blocked` was always the
// right answer for those — it just had no way to know it was the answer.
export const PROTECTED_PATHS_BRIEF = [
  "You may not create, edit or delete files that a later step executes or loads as instructions:",
  "package manifests and lockfiles (package.json, package-lock.json, pnpm-lock.yaml, yarn.lock, .npmrc),",
  "build and test tool configs (vite, vitest, next, webpack, jest, mocha, karma, cypress, babel, playwright, tailwind and the like),",
  "anything under scripts/, .husky/, .github/workflows/, .github/actions/, .claude/, .codex/ or .agents/,",
  "agent instruction files (CLAUDE.md, AGENTS.md, AGENTS.override.md, .mcp.json),",
  "the repository's own git metadata (.gitattributes, .gitmodules),",
  "container and CI manifests (Dockerfile, docker-compose.yml, .gitlab-ci.yml, Jenkinsfile),",
  "and the build manifests of other ecosystems (pyproject.toml, Cargo.toml, go.mod, pom.xml, Gemfile and their lockfiles).",
  "The same goes for a symbolic link named like one of those files or folders, or pointing at one, and for the files such a link already leads to.",
  "If the task cannot be finished without touching one of those, do not touch it: return status 'blocked' naming the file and what you would have changed in it.",
  "A human does that part.",
].join(" ");

export const IMPORTS_UNREAD = "the agent instruction files import more with @ than the worker follows, so it cannot tell whether the change edits such a file";

export const IMPORTS_BRIEF = "The same goes for any file that CLAUDE.md or AGENTS.md imports with @.";

export const AGENT_INSTRUCTION_FILE =
  /(^|\/)(CLAUDE(\.local)?\.md|AGENTS(\.local|\.override)?\.md|\.mcp\.json)$|(^|\/)\.(claude|codex|agents)\//i;

// Files whose contents a later gate executes. package.json is the sharp one: the build gate runs
// npm on the worktree, so a lifecycle script added here would run before any reviewer sees it.
//
// The build gate passes --ignore-scripts to `npm ci`, which closes lifecycle hooks — but it then
// runs `npm run build`, and whatever that resolves to is executed in full. In this repository that
// is `next build`, which imports next.config.ts: arbitrary code, run by the gate whose job is to
// check the change (BP-333). The same holds for every bundler and test-runner config a build or
// test script loads, and for scripts/, because a package.json script pointing at scripts/build.js
// means editing that file is code execution without touching package.json at all.
// `.gitattributes` earns its place here for a reason the rest of the list does not share: it does
// not run anything itself, it decides what git SHOWS. `filter.<name>.smudge` and
// `diff.<driver>.textconv` are selected per path by an attribute; a bare `-diff` needs no driver
// and no config at all, and makes a patch read `Binary files … differ`.
//
// Two things this does NOT achieve, said here because two drafts of this comment have claimed one
// or the other. It does not stop the attack — the untracked `.git/info/attributes` is the same
// attribute with nothing tracked to refuse, and neither is the only way; what closes it is
// `DiffStats.suppressedDiffs`, read off `--numstat` where every cause converges. And tripping this
// gate is what OPENS the decision panel, so refusing the path is not by itself a reason the change
// cannot be accepted.
//
// `.gitmodules` is its neighbour: it names other repositories a checkout pulls in.
// `.git/hooks` used to be one of the directories below, and could not match in practice: the only
// thing that stages a change here is `commitAll`'s `git add`, which refuses a path with a `.git`
// component — measured on git 2.50.1 — so `diff.changedFiles` (from `git diff --numstat` against
// what actually got committed) never carries one either. Low-level plumbing (`mktree`, `hash-object`
// plus `update-ref`) CAN build a tree that names such a path — measured, `--numstat` will print it —
// but the agent has no Bash in its tool list to reach those, and even a hook that got there some
// other way would run under `core.hooksPath=/dev/null` and delivery's `--no-verify`. `.husky/` is a
// real hook install path `git add` does track, which is what made the dead clause easy to miss
// (BP-310).
export const EXECUTABLE_CONFIG_FILE =
  /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.ya?ml|\.npmrc|\.yarnrc(\.yml)?|binding\.gyp)$|(^|\/)(next|vite|webpack|rollup|babel|astro|svelte|nuxt|tailwind|postcss|esbuild|metro|remix|gatsby)\.config\.[cm]?[jt]sx?$|(^|[/._-])((vitest|jest|playwright|cypress)([._-][^/]*)?\.config([._-][^/]*)?\.([cm]?[jt]sx?|json)|vitest\.(workspace|projects)([._-][^/]*)?\.([cm]?[jt]s|json)|karma([._-][^/]*)?\.conf([._-][^/]*)?\.([cm]?[jt]s|coffee|ls))$|(^|\/)(\.mocharc([._-][^/]*)?\.([cm]?js|ya?ml|jsonc?)|cypress\.json|jest([._-][^/]*)?\.json)$|(^|\/)(\.babelrc(\.[cm]?js(on)?)?|Makefile|CMakeLists\.txt|\.gitattributes|\.gitmodules)$|(^|\/)(\.husky|\.github\/workflows|\.github\/actions|scripts)\//i;

// Manifests that decide what runs *after* this change lands, in a repository whose gates are npm's.
// On a project's own commands they decide what runs here too, with OWN_COMMANDS_FILE beside them.
//
// The hazard is the same one .github/workflows carries. Under an agent that merges without a
// review gate, a change to a build backend, a task runner or a dependency pin reaches the default
// branch with no human in the loop, and the target's own CI executes it there.
//
// Matched at any depth, not only at the repository root: this repository alone has two manifests
// (root and worker/), and an agent editing worker/package.json is doing the same thing as
// one editing the root — so anchoring to the root would protect the least interesting one.
export const BUILD_MANIFEST_FILE =
  /(^|\/)(pyproject\.toml|poetry\.lock|Pipfile(\.lock)?|requirements[^/]*\.txt|setup\.(py|cfg)|tox\.ini|pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|gradle\.properties|Gemfile(\.lock)?|Rakefile|Cargo\.(toml|lock)|go\.(mod|sum)|composer\.(json|lock)|mix\.exs|pubspec\.yaml|Dockerfile|docker-compose\.ya?ml|\.gitlab-ci\.ya?ml|Jenkinsfile)$/i;

// A project's own commands (BP-985): the job package.json and scripts/ do for the npm gates, so an
// agent cannot rewrite what `./gradlew test` executes and have the gate pass having judged nothing.
// Only there: an npm project can hold an `android/gradlew` that no gate of its runs. A list, so it
// closes these names and not the category; a suite can always be gutted through test code.
export const OWN_COMMANDS_FILE =
  /(^|\/)(gradlew(\.bat)?|mvnw(\.cmd)?|\.?justfile|Taskfile(\.dist)?\.ya?ml|noxfile\.py|\.?pytest\.ini|conftest\.py|build\.rs|GNUmakefile|go\.work(\.sum)?|libs\.versions\.toml|Package\.swift|Directory\.Build\.(props|targets)|deno\.jsonc?|bunfig\.toml|phpunit\.xml(\.dist)?|uv\.lock|BUILD(\.bazel)?|WORKSPACE|build\.sbt)$|\.(mk|csproj|gradle)$|(^|\/)(gradle\/wrapper|\.mvn|\.cargo|buildSrc)\//i;

/**
 * A file that decides what CI itself does.
 *
 * Its own predicate rather than another clause in `isProtectedPath`, because these are the one
 * family a person may not accept through the decision panel. The reason is narrower than the first
 * draft of that design gave: workflow files are not the line between "executes" and "does not" —
 * almost everything on the list above executes, and on this repository `npm ci` runs on every
 * push. What excluding them buys is that the agent cannot change *what CI does*: for a `push`
 * event GitHub runs the workflow from the pushed ref, and a workflow diff is the hardest thing on
 * the list to read for safety.
 *
 * Everything under `.github/actions` is here for the same reason, and the WHOLE directory rather
 * than its `action.yml`: a composite or JavaScript action's manifest is a few lines naming an
 * implementation beside it, and replacing `index.js` changes what every workflow referencing that
 * action does on push just as surely as editing the manifest would.
 * It is also on the protected list above — this predicate narrows what may be ACCEPTED and never
 * widens what the gate refuses, so a family that is unacceptable here has to be refused there too,
 * or a change touching only a composite action would sail past the gate with nothing to accept.
 */
export const WORKFLOW_FILE =
  /(^|\/)\.github\/workflows\/[^/]+\.ya?ml$|(^|\/)\.github\/actions\//i;

export function isWorkflowPath(file: string): boolean {
  return WORKFLOW_FILE.test(asOnDisk(file));
}

export function isAgentInstructionPath(file: string): boolean {
  return AGENT_INSTRUCTION_FILE.test(asOnDisk(file));
}

/** Every file this gate treats as deciding what gets executed, here or after the change lands. */
export function isProtectedPath(file: string): boolean {
  const name = asOnDisk(file);
  return AGENT_INSTRUCTION_FILE.test(name) || EXECUTABLE_CONFIG_FILE.test(name) || BUILD_MANIFEST_FILE.test(name);
}

function isListed(file: string, commands: GateCommands): boolean {
  return isProtectedPath(file) || (usesOwnCommands(commands) && OWN_COMMANDS_FILE.test(asOnDisk(file)));
}

const PATHS_BEHIND_A_LINK = ["", "x.yml", "workflows/x.yml", "wrapper/x.yml"];

/** Whether a link at this path, or to it, stands for something the rule refuses (BP-1302). */
function standsFor(name: string, rule: (file: string) => boolean): boolean {
  return PATHS_BEHIND_A_LINK.some((behind) => rule(posix.join(name, behind)));
}

/** One thing in a change that a rule refuses: a file, a link with its target, or a file read through a link. */
export interface Hit {
  path: string;
  target?: string;
  through?: string;
}

interface Rule {
  file: (file: string) => boolean;
  link: (link: TreeLink) => boolean;
  /** What is left to refuse under a folder of this name, as a key. See readThroughLinks. */
  standing: (name: string) => string;
}

type Judged = Pick<DiffStats, "changedFiles" | "symlinks" | "unchangedLinks" | "instructionImports">;

/** Every hit once, those that say the most first: a long list is cut from its end. */
function hitsOf(diff: Judged, rule: Rule): Hit[] {
  const changed = [...new Set([...diff.changedFiles, ...diff.symlinks.map(({ path }) => path)])];
  const hits: Hit[] = [
    ...diff.symlinks.filter(rule.link),
    ...readThroughLinks(changed, diff.unchangedLinks, rule.file, rule.standing),
    ...diff.changedFiles.filter(rule.file).map((path) => ({ path })),
  ];
  const seen = new Set<string>();
  return hits.filter(({ path }) => !seen.has(path) && seen.add(path));
}

const standingFor = (rule: (file: string) => boolean) => (name: string) => {
  const key = PATHS_BEHIND_A_LINK.map((behind) => (rule(posix.join(name, behind)) ? "1" : "0")).join("");
  return key.includes("1") ? key : "";
};

const targetOf = ({ path, target }: TreeLink) => posix.join(posix.dirname(path), target);

/** What the Protected files gate refuses in every run. */
export function protectedHits(diff: Judged, commands: GateCommands = NPM_GATES): Hit[] {
  const listed = (file: string) => isListed(file, commands);
  const standing = standingFor(listed);
  return hitsOf(diff, {
    file: (file) => listed(file) || namedByGateCommand(file, commands),
    link: (link) => standsFor(link.path, listed) || standsFor(targetOf(link), listed) || namedByGateCommand(link.path, commands) || holdsGateCommandFile(link.path, commands),
    standing: (name) => (namedByGateCommand(name, commands) || holdsGateCommandFile(name, commands) ? name : standing(name)),
  });
}

/** What the gate refuses in a run: where the work was sent back, what an instruction file imports too, since remarks can carry somebody else's words. */
export function hitsIn(task: Parameters<typeof wasSentBack>[0], diff: Judged, commands: GateCommands = NPM_GATES): Hit[] {
  const hits = protectedHits(diff, commands);
  return wasSentBack(task) ? withImports(diff, hits) : hits;
}

/** The hits, with the files an instruction file imports. */
export function withImports({ instructionImports }: Judged, hits: Hit[]): Hit[] {
  const known = new Set(hits.map(({ path }) => path));
  return [...hits, ...(instructionImports ?? []).filter((path) => !known.has(path)).map((path) => ({ path }))];
}

export function instructionHits(diff: Judged): Hit[] {
  return hitsOf(diff, {
    file: isAgentInstructionPath,
    link: (link) => standsFor(link.path, isAgentInstructionPath) || standsFor(targetOf(link), isAgentInstructionPath),
    standing: standingFor(isAgentInstructionPath),
  });
}

/** A link by its own name only: GitHub runs what is at `.github/workflows`, not what points there. */
export function workflowHits(diff: Judged): Hit[] {
  return hitsOf(diff, {
    file: isWorkflowPath,
    link: ({ path }) => standsFor(path, isWorkflowPath),
    standing: standingFor(isWorkflowPath),
  });
}

const MAX_NAME = 80;

/** A name from the change as a refusal prints it: one line of code, with nothing in it that ends the code. */
function inCode(name: string, max: number): string {
  const clean = name.replace(/[\p{C}\p{Zl}\p{Zp}`]+/gu, " ").replace(/\s+/g, " ").trim();
  const half = Math.floor((max - 1) / 2);
  const short = clean.length <= max ? clean : `${clean.slice(0, half)}…${clean.slice(-half)}`.replace(/\p{Cs}/gu, "");
  return `\`${short || "?"}\``;
}

/** The first few names and a count, so that no list can push out the sentence it sits in. */
export function named(hits: Hit[], { keep = 5, max = MAX_NAME } = {}): string {
  const shown = hits.slice(0, keep).map(({ path, target, through }) => {
    if (target !== undefined) return `${inCode(path, max)} → ${inCode(target, max)}`;
    return through === undefined ? inCode(path, max) : `${inCode(path, max)}, which the link ${inCode(through, max)} leads to`;
  });
  return shown.join(", ") + (hits.length > keep ? ` and ${hits.length - keep} more` : "");
}

/** What is wrong with where the change's links lead, or null (BP-509, BP-1304). See links.ts. */
export function linkFault(links: FaultyLink[], shown?: Parameters<typeof named>[1]): string | null {
  const leaving = links.filter(({ fault }) => fault === "leaves");
  if (leaving.length > 0) return `the change makes a symlink lead out of the checkout (${named(leaving, shown)})`;
  if (links.length > 0) {
    return `the change makes a symlink lead nowhere that can be worked out (${named(links, shown)}): it loops, passes through too many links, or shares its name with another file`;
  }
  return null;
}

/**
 * What no agent may push, whatever it is composed of (BP-1127). The Protected files gate is optional
 * now; these three are not. A workflow or action runs in Actions with the repository's secrets on
 * the push itself, before anyone reads it; a submodule pointer and an escaping symlink have no
 * reading anybody could do.
 */
export function refusedAtPush(diff: Pick<DiffStats, "gitlinks" | "faultyLinks"> & Judged): string | null {
  const workflows = workflowHits(diff);
  if (workflows.length > 0) {
    return `the change edits CI workflows or actions (${named(workflows)}), which GitHub runs with the repository's secrets as soon as they are pushed. A human has to make that change.`;
  }
  if (diff.gitlinks.length > 0) {
    return `the change moves a submodule pointer (${named(diff.gitlinks.map((path) => ({ path })))}), which nothing here can read. A human has to look at this.`;
  }
  const fault = linkFault(diff.faultyLinks);
  return fault && `${fault}. A human has to look at this.`;
}

export function protectedPathsGate(commands: GateCommands = NPM_GATES): Gate {
  return {
    name: "protected-paths",
    async run({ task, diff }) {
      // Refused outright, for the reason the symlink below is: every rule this gate applies is
      // about paths, and a submodule pointer is a path standing for a whole repository nothing
      // here fetches. It measures `1  1`, so `diff-size` sees a two-line change; it needs no
      // `.gitmodules` edit, so nothing on the protected list matches; and the patch is two object
      // ids, so a reviewer — model or human — is shown nothing about what it now points at.
      // Deliberately refused rather than allowed and reported: unlike a binary file, there is no
      // reading of it that a person could do in a pull request either (BP-603).
      if (diff.gitlinks.length > 0) {
        return {
          ok: false,
          reason: `the change moves a submodule pointer (${named(diff.gitlinks.map((path) => ({ path })))}). The whole of that change is two object ids, in a repository these gates never fetch, so nothing here, and nothing in the pull request, can say what it now brings in. A human has to look at this.`,
        };
      }

      const fault = linkFault(diff.faultyLinks);
      if (fault) {
        return {
          ok: false,
          reason: `${fault}. Every rule this gate applies is about paths, and a symlink is one path that stands for another, so a later step reading inside the tree would be reading whatever that names. A human has to look at this.`,
        };
      }

      if (wasSentBack(task) && diff.instructionImports === null) return { ok: false, reason: `${IMPORTS_UNREAD}. A human has to look at this.` };

      const hits = hitsIn(task, diff, commands);
      if (hits.length === 0) return { ok: true, reason: "" };

      return {
        ok: false,
        reason: `the change touches files that later steps execute or load as their own instructions (${named(hits)}). A lifecycle script or an agent instruction added here would run before any reviewer could read it, so a human has to review this, not an agent, and not a gate running inside the same tree.`,
      };
    },
  };
}
