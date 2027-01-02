import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from "fs";
import { basename, dirname, isAbsolute, join, resolve } from "path";
import { UNCONFINED_ESCAPE_HATCH, unconfinedAgentAllowed } from "./env.js";
import { ResolvedTool, unresolvedToolReason } from "./tool-path.js";

/**
 * Runs the agent under a kernel sandbox that cannot write outside the worktree.
 *
 * `--permission-mode bypassPermissions` is what the implementer step needs to work unattended, and
 * under it `Write` takes an absolute path anywhere the uid can reach. `HOME` is forwarded on
 * purpose (env.ts) because the CLI authenticates from its logged-in session there — so the shortest
 * escape is `$HOME/.claude/settings.json`, whose hooks run a shell command on the *next* `claude`
 * invocation. Nothing downstream can see it: the file is outside the repository, so it never
 * reaches `collectDiff` and `protected-paths` cannot match a path it is never given. `~/.zshrc`,
 * `~/Library/LaunchAgents/*.plist` and `~/.gitconfig` are the same escape with different timing.
 *
 * Not a per-run `HOME`, which is what BP-349 originally proposed. Measured on 2026-09-12: a fresh
 * home answers `Not logged in · Please run /login`, with or without a `hasCompletedOnboarding`
 * file, and there is no credential file under `~/.claude` to copy into one. It would not have been
 * enough either — moving `HOME` does not stop `/Users/<operator>/.claude/settings.json` being
 * written by name, and `USER` is on the same allowlist that forwards `HOME`.
 *
 * Writes a *daemon* performs on the process's behalf are the other half, and `file-write*` cannot
 * see them: `(allow default)` leaves `process-exec` and `mach-lookup` open, so `defaults write
 * <domain> <key> <value>` returned 0 under this profile and cfprefsd wrote the plist under
 * `~/Library/Preferences`, outside the worktree. BP-608 is what opened it — the tool allowlist used
 * to close it by giving the agent no shell, and then the npm gates moved inside this profile, where
 * a test file that spawns `defaults` is run by the Test gate. The deny on cfprefsd's two service
 * names closes it, measured on macOS 26.6: the same command answers "Could not write domain" and
 * writes nothing, while the worktree stays writable.
 *
 * What that deny costs was measured rather than assumed, because a `mach-lookup` deny is not a
 * write-only deny and the profile deliberately leaves reads alone: under it `defaults read -g` still
 * answers, `npm ci`, `npm run build` and `npm test` all exit 0 on a real package, `git` commits, and
 * `claude -p` exits 0 under both of executor.ts's `--tools` lists with no permission denial on
 * stderr. Preferences a daemon *caches* for a client are the part no measurement here covers: a
 * program that reads one only through cfprefsd sees the default instead, which for the run is the
 * same class of answer as a fresh account.
 *
 * Launching is the same shape (BP-807): `open -g -j <bundle>` returned 0 under this profile and the
 * bundle's program ran with ppid 1, unconfined. The deny below names the services a launch and an
 * AppleEvent go through, measured on macOS 26.6.2; `npm ci`, `npm run build`, `npm test`, git and
 * the executor's real `claude -p` still succeed under it.
 *
 * Still open, and it is the same shape: every other daemon reachable by `mach-lookup`. Naming
 * cfprefsd closes the channel somebody measured, not the category — a denylist of service names
 * cannot be completed, for the reason the comment above declines to denylist the instruction
 * channels in the operator's home.
 *
 * The gates are inside it too, since BP-608: `npm ci`, `npm run build` and `npm test` run
 * agent-written code — a test file is exactly what an Implement step is asked to write — and they
 * used to run as the worker's uid with nothing confining them, which made the escape above
 * reachable in two moves rather than closed. `gates/confined-npm.ts` owns what each of them may
 * write, and `gates/npm-confinement.integration.test.ts` runs a suite that tries to plant a hook.
 *
 * Children inherit it: `sandbox(7)` states that new processes inherit the sandbox of their parent,
 * and `sandbox.integration.test.ts` drives a grandchild to confirm it here.
 *
 * Measured the same day, and the limits of the measurement matter: under the profile below, and
 * with the `--tools` lists executor.ts actually passes, `claude -p` exits 0 with empty stderr and
 * no permission denials, and needs no write access to `~/.claude` or `~/.claude.json`. That is what
 * lets the allowance stay a list of directories rather than a denylist of the instruction channels
 * inside the operator's home.
 *
 * Those three signals cannot see a *tool* that fails, though — the model routes around one and
 * still reports success. Measured: with Bash in the list, its scratch root `/tmp/claude-<uid>/…`
 * is outside the worktree and not TMPDIR-derived, so every Bash call fails EPERM while the run
 * still exits 0. Neither spawn gives the agent Bash, so nothing is broken today; the claim above
 * holds for those tool lists and not for a wider one. Whoever adds a tool re-measures at the tool
 * level, because no test here runs the real CLI.
 */

// Absolute, not `sandbox-exec` on the PATH. The worker extends its own PATH with directories
// preflight resolved, and a wrapper whose job is to constrain a hostile process must not be
// findable at a name: anything earlier on that PATH would silently become the sandbox. macOS keeps
// it here; a machine where it is not gets a refusal from preflight rather than a green row.
export const SANDBOX_COMMAND = "/usr/bin/sandbox-exec";

// The operator's own risk acceptance lives in env.ts, which owns reading this process's
// environment. It means the same thing on every platform — run the agent unconfined — so there is
// one sentence to read rather than a matrix.
// The way out comes first. The fleet screen renders this row on one truncated line (BP-606), so
// whatever is at the end is what an operator never reads — and what they need is the thing to do.
export const UNCONFINED_REASON =
  `set ${UNCONFINED_ESCAPE_HATCH}=1 on this machine to run anyway, accepting that the agent could ` +
  "then write anywhere this user can: there is no sandbox here to confine it with, because seatbelt is macOS only";

/**
 * What a machine whose operator has accepted the risk says on the fleet screen. Here rather than
 * inside preflight.ts so both operator-facing sentences sit together, and so both can be held
 * against the e2e that asserts them (unconfined-reason.contract.test.ts).
 */
export const UNCONFINED_ACCEPTED_DETAIL =
  `${UNCONFINED_ESCAPE_HATCH} is set; the agent runs with nothing confining its writes and can reach anything this user can`;

/**
 * No `confined` flag. Nothing at run time consumes one, and a field that exists so a log line can
 * mention it is a second source of truth next to the preflight row. The question it would answer —
 * "was this produced by a confined agent?" — is about a *run*, read weeks later off a merged pull
 * request, and the fleet row cannot answer that because it is recomputed at boot. If it is ever
 * asked, it belongs on RunRecord beside `agentName`, which exists for exactly that reason.
 */
export type Confinement =
  | { command: string; args: string[] }
  // `replaced` when the refusal is a recorded directory that is no longer itself: the run's doing,
  // not the machine's, so it must not be accounted as a machine that cannot confine
  | { refusal: string; replaced?: string };

/** A directory as it was when the worker made it: its real path, and which directory that was. */
export interface RecordedDir {
  path: string;
  dev: number;
  ino: number;
}

export interface DirStat {
  dev: number;
  ino: number;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface ConfineOptions {
  /**
   * Directories the child may write to. Everything else is denied, including `$HOME`. The worktree
   * is always a `RecordedDir`: a confined step can replace the directory it was given with a
   * symlink, so a path resolved at the next spawn would be wherever that symlink points (BP-804).
   */
  writable: (string | RecordedDir)[];
  platform?: NodeJS.Platform;
  realpath?: (path: string) => string;
  lstat?: (path: string) => DirStat;
  env?: NodeJS.ProcessEnv;
  /** Defaults to "open"; "loopback" refuses every outbound connection except to this machine. */
  network?: Network;
  /**
   * Refuses reads under these homes, but for the writable directories and `readable`. `keychain` keeps
   * the login keychain's daemon: a CLI's session is in there, so only a coding CLI gets it. `walked`
   * are paths the child reaches by name: the links on the way to them can be followed, and nothing else.
   */
  sealedHomes?: { homes: string[]; readable: string[]; walked?: string[]; keychain?: boolean };
}

/**
 * The parent is resolved and the directory itself never is. Every writable directory is a child of
 * one no confined process may write, so the parent cannot have been swapped; the leaf can, by any
 * process that was allowed it, and a leaf that is now a symlink is refused rather than followed.
 * Seatbelt matches the resolved path of each access, so a literal path that becomes a symlink after
 * this check permits nothing through it — measured on macOS 26.6.2.
 */
export function recordDir(
  path: string,
  realpath: (path: string) => string = realpathSync,
  lstat: (path: string) => DirStat = lstatSync,
): RecordedDir {
  const absolute = resolve(path);
  const real = join(realpath(dirname(absolute)), basename(absolute));
  const stat = lstat(real);
  if (stat.isSymbolicLink()) throw new Error(`${real} is a symlink, not a directory`);
  if (!stat.isDirectory()) throw new Error(`${real} is not a directory`);
  return { path: real, dev: stat.dev, ino: stat.ino };
}

/** How `dir` differs from the directory recorded, or null while it is that same directory. */
export function dirReplaced(dir: RecordedDir, lstat: (path: string) => DirStat = lstatSync): string | null {
  let stat: DirStat;
  try {
    stat = lstat(dir.path);
  } catch {
    return `${dir.path} removed`;
  }
  if (stat.isSymbolicLink()) return `${dir.path} replaced by a symlink`;
  if (!stat.isDirectory()) return `${dir.path} replaced by something that is not a directory`;
  if (stat.dev !== dir.dev || stat.ino !== dir.ino) return `${dir.path} replaced by another directory`;
  return null;
}

export type Network = "open" | "loopback";

// For the gates that run agent-written code (BP-720): reads stay open, so a test can read a
// credential under HOME, and this is what stops it sending one off the machine. Measured on macOS
// 26.6, and what it leaves open:
// - SBPL accepts only `*` or `localhost` as a host, and `localhost` is every address this machine
//   holds: 127.0.0.1, ::1 and its own LAN address connect, 127.0.0.2 and another LAN host get EPERM.
//   Any listener here is reachable, a forwarding proxy included. It also ignores an IPv6 scope, so
//   fe80::1%en0 or %utun0 passes: UDP is sent and a SYN goes out on that link. `remote ip4` would
//   close it and costs ::1, where node binds "localhost" on this machine.
// - Unix sockets stay allowed but for NAMED_SERVICE_DENIES (BP-810), which `profileWith` appends
//   after this block, and with them getaddrinfo through mDNSResponder: a name still resolves,
//   which is a DNS channel, while the connection to it is refused.
// - Daemons fetch on a process's behalf, outside the profile: nsurlsessiond (a background
//   NSURLSession), trustd (a certificate's AIA and OCSP URLs) and WebKit's networking process each
//   reached a listener from a process with no network at all, and a deny on the name closes each.
//   The nsurlsessiond deny alone also stops WebKit's here, and `security` reaches trustd through
//   trustd.agent, so only the unit test's string pin fails on removing the WebKit name or
//   com.apple.trustd alone. On macOS 15.8.2 trustd's log showed it refusing private addresses by
//   itself and opening a connection for a public one, so its deny stays. A denylist of service
//   names: it closes these three, not the category.
const LOOPBACK_ONLY = [
  "(deny network-outbound)",
  '(allow network-outbound (remote ip "localhost:*") (remote unix-socket))',
  '(deny mach-lookup (global-name "com.apple.nsurlsessiond") (global-name "com.apple.trustd") (global-name "com.apple.trustd.agent") (xpc-service-name "com.apple.WebKit.Networking"))',
];

// `(allow default)` sets the default decision for operations the profile has no filter for. It is
// not a rule competing by position, and the order below is conventional rather than load-bearing:
// measured on macOS 26.6.2, this profile denies the outside write with `(allow default)` moved last
// AND with the deny placed after the allow-back. What IS load-bearing is that the deny exists at
// all — the same profile without it lets the write through, measured in the same run.
//
// No claim here about which rule "wins", in either direction: Apple has never published SBPL's
// semantics (`sandbox-exec(1)` documents only `-p`, and both it and `sandbox_init(3)` are marked
// deprecated), and the third-party accounts say first-match, which does not match the measurement
// above either. The measurement is the only thing this comment is willing to assert.
//
// Between two rules on one operation that both match, order was measured to matter: a
// network-outbound allow placed after a named unix-socket deny reopened it (BP-810). That is why
// `profileWith` puts PROFILE_TAIL after everything else.
//
// Reads are untouched here. The npm gates read as the operator does, and the home is shut to the
// agent and the reviewer by `sealedHomes`, which keeps the CLI's own session open (BP-307).
function profileFor(names: string[]): string {
  const allowWrites = names.map((name) => `(subpath (param "${name}"))`).join(" ");
  return [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    // stream-json rides stdout, and a gate's npm redirects to the discard. Named rather than
    // `(subpath "/dev")`, which would also permit whatever else the uid can open under there.
    '(allow file-write-data (literal "/dev/null"))',
    `(allow file-write* ${allowWrites})`,
    // A write this process does not perform: `defaults write <domain> …` asks cfprefsd, which runs
    // outside the profile, and the plist lands under `~/Library/Preferences` with `file-write*`
    // denied and exit 0. Both names, because the per-user agent answers when the daemon does not.
    // Denying the lookup rather than the exec: `defaults` is one of many clients, and a denylist of
    // programs is the game sandbox.ts already refuses to play.
    '(deny mach-lookup (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent"))',
    // A process this one never spawns (BP-807): `open`, NSWorkspace and osascript ask a daemon to
    // launch an app, and it runs outside the profile with ppid 1. LaunchServices launches through
    // CoreServicesUIAgent (quarantine-resolver) and falls back to RunningBoard, so both go; lsd's
    // modifydb registers a bundle's URL handlers for a later launch; appleeventsd hands out the
    // port an AppleEvent to another app needs.
    '(deny mach-lookup (global-name "com.apple.coreservices.quarantine-resolver") (global-name "com.apple.runningboard") ' +
      '(global-name "com.apple.lsd.modifydb") (global-name "com.apple.coreservices.appleevents"))',
  ].join("\n");
}

// Local daemons that run a command or a container for whoever connects (BP-810): Docker Desktop,
// colima, OrbStack and podman; tmux and screen servers; watchman, whose triggers spawn commands.
// A denylist rather than an AF_UNIX deny, so a test suite's own socket still connects. Matched by
// where each daemon puts its socket rather than by a path resolved here, so a relocated home still
// matches; seatbelt matches the resolved path, so a symlink does not get round it.
// Always the last rules of a profile (`profileWith`): measured, a later
// `(allow network-outbound (remote unix-socket))` reopens every socket named here.
export const NAMED_SERVICE_DENIES = [
  "(deny network-outbound (remote unix-socket (path-regex " +
    '#"/docker\\.sock$" #"/\\.docker/" #"/Library/Containers/com\\.docker\\.docker/" #"/\\.colima/" #"/\\.config/colima/" ' +
    '#"/\\.orbstack/" #"/\\.local/share/containers/podman/" #"^/private/var/folders/[^/]+/[^/]+/T/podman/")))',
  // Unanchored for tmux: a `$TMUX_TMPDIR` set only in the operator's shell is invisible to a
  // LaunchAgent, and tmux always appends `tmux-<uid>` to it. macOS's own screen uses a FIFO in
  // `.screen`, which the write deny already refuses to open.
  "(deny network-outbound (remote unix-socket (path-regex " +
    '#"/tmux-[0-9]+/" #"/\\.screen/" #"/u?screens/S-[^/]+/" #"/watchman/[^/]+-state/")))',
  // The binary, not launchd: enable/disable/bootout/kickstart reach launchd over the bootstrap port,
  // which no mach-lookup names. A plain copy is killed by AMFI, but one re-signed ad hoc in the
  // worktree runs, as does anything that speaks to launchd itself (measured, BP-810).
  '(deny process-exec (literal "/bin/launchctl"))',
  // BP-813: with the socket and state dir refused, `watchman get-sockname` fails with an exit code,
  // which jest 30 waits on forever and then exits 0 having run no test. Refused its exec, jest 30
  // reads EPERM as "not installed", jest 29 and metro fall back on any error, and they crawl. Unanchored,
  // because Homebrew, MacPorts and a manual install all resolve to a different path.
  '(deny process-exec (regex #"/watchman$"))',
];

// BP-809: `(allow default)` let a confined process stop or kill any process of this uid — the
// worker, the reaper and its probe, the operator's shell. `same-sandbox` is this spawn's own
// sandbox instance: itself, its children, and what they setsid; not another spawn with the same
// profile. Measured, a signal from outside into the sandbox is unaffected, so the worker's timeout
// and the reaper still kill; a later `(allow signal)` reopens it, so it sits in the tail.
export const OWN_SANDBOX_SIGNALS_ONLY = ["(deny signal)", "(allow signal (target same-sandbox))"];

export const PROFILE_TAIL = [...NAMED_SERVICE_DENIES, ...OWN_SANDBOX_SIGNALS_ONLY];

// For a project on its own gate commands (BP-985), which the project's owner chooses and which may run
// on somebody else's machine with the network open. The agent's steps get it too, or a steered `Read`
// would put a key in a test file for the next gate to send; a CLI's session then stays readable through
// `sessionReadable`. A read under a shut home answers ENOENT rather than EPERM: yarn opens a `.yarnrc` in
// every parent with no `stat` first and stops on any other error, and go and cargo do the same with what
// they find on the way up. It also keeps a size from being probed. Existence is shut by name, for the
// files in each parent of a writable directory, which is where a tool walking up looks: yarn 1 stops on
// a `package.json` there that exists and will not read. Shut for the whole home, mkdir answers ENOENT under
// a parent that exists and node's recursive mkdir goes round for ever, which held the agent on an
// operator's hook until the run timed out, so everywhere else `access` can confirm a guessed name. Each
// parent of what stays readable answers its metadata, or node and java could not resolve a path through
// it. So does each link between the program, or a PATH entry, and where it really is (BP-1308): metadata
// is what following a link takes, measured, so not even a file put in the link's place could be read. The
// keychain goes through a daemon, and an ssh-agent or a password manager's agent signs for whoever
// connects, so reading nothing would not stop either; both agents' sockets are refused by where they
// live, which leaves a project's own socket in its worktree alone.
function sealedHomeRules(homeNames: string[], readableNames: string[], ancestorNames: string[], besideNames: string[], writableNames: string[], keychain: boolean): string[] {
  const under = (names: string[]) => names.map((name) => `(subpath (param "${name}"))`).join(" ");
  const exactly = (names: string[]) => names.map((name) => `(literal (param "${name}"))`).join(" ");
  const sockets = (rule: string, names: string[]) => names.map((name) => `(${rule} network-outbound (remote unix-socket (subpath (param "${name}"))))`);
  return [
    `(deny file-read* (with errno ENOENT) ${under(homeNames)})`,
    ...(besideNames.length ? [`(deny file-test-existence (with errno ENOENT) ${exactly(besideNames)})`] : []),
    ...(readableNames.length ? [`(allow file-read* file-test-existence ${under(readableNames)})`] : []),
    ...(ancestorNames.length ? [`(allow file-read-metadata ${exactly(ancestorNames)})`] : []),
    ...(keychain ? [] : ['(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd"))']),
    ...sockets("deny", homeNames),
    ...sockets("allow", writableNames),
    '(deny network-outbound (remote unix-socket (path-regex #"^/private/tmp/com\\.apple\\.launchd\\.[^/]+/Listeners$")))',
  ];
}

// A folder has more than one spelling: the disk ignores case, and the data volume is mounted here too.
// Measured on macOS 26.6: a subpath rule ignores case as well, and never matches this second spelling
const DATA_VOLUME = "/System/Volumes/Data";

function identity(path: string, read: (path: string) => { dev: number; ino: number } = lstatSync): string | null {
  try {
    const { dev, ino } = read(path);
    return `${dev}:${ino}`;
  } catch {
    return null;
  }
}

/** The one spelling the kernel matches a rule against, with every link resolved; throws like realpath. */
export function kernelPath(path: string): string {
  const real = realpathSync.native(path);
  const short = real.startsWith(`${DATA_VOLUME}/`) ? real.slice(DATA_VOLUME.length) : real;
  return identity(short) === identity(real) ? short : real;
}

/** Whether a path is a directory or something under it, by which folders they are and not by how they are spelt. */
export function directoryHolds(directory: string, path: string): boolean {
  if (path === directory || path.startsWith(directory === "/" ? "/" : `${directory}/`)) return true;
  const held = identity(directory, statSync);
  if (!held) return false;
  for (let at = path; ; at = dirname(at)) {
    if (identity(at) === held) return true;
    if (at === dirname(at)) return false;
  }
}

// The leaf keeps its name: it may be a link, or not be there
function parentInKernelSpelling(path: string): string {
  try {
    return join(kernelPath(dirname(path)), basename(path));
  } catch {
    return path;
  }
}

// Every directory from a path up to the outermost home it sits under, that home included
function ancestorsUnder(homes: string[], paths: string[]): string[] {
  const found = new Set<string>();
  for (const path of paths.map(parentInKernelSpelling)) {
    const [home] = homes.filter((candidate) => path.startsWith(`${candidate}/`)).sort((a, b) => a.length - b.length);
    if (!home) continue;
    for (let parent = dirname(path); parent.length >= home.length; parent = dirname(parent)) found.add(parent);
  }
  return [...found];
}

// The kernel's own limit for one lookup (MAXSYMLINKS), measured on macOS 26.7.5: 32 links start, 33 answer ELOOP
const MAX_LINKS = 32;

function linkTarget(path: string): string | null {
  try {
    return readlinkSync(path);
  } catch {
    return null;
  }
}

/** Every link the kernel follows from a path to the real file, each by its own real path, or null past MAX_LINKS. */
export function linksOnTheWay(path: string): string[] | null {
  const links: string[] = [];
  const ahead = path.split("/");
  let reached = "/";
  while (ahead.length) {
    const next = join(reached, ahead.shift()!);
    const target = linkTarget(next);
    if (target === null) {
      reached = next;
      continue;
    }
    links.push(next);
    if (links.length > MAX_LINKS) return null;
    if (isAbsolute(target)) reached = "/";
    ahead.unshift(...target.split("/"));
  }
  return links;
}

// Each name costs the profile, and not linearly: 2,000 took seven seconds to compile, on every spawn. The
// shortest go first, since a parent may be a directory of downloads and what a tool looks for is short
const MAX_FILES_BESIDE_A_PARENT = 64;

function filesBeside(directories: string[]): string[] {
  return directories.flatMap((directory) => {
    try {
      const names = readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name);
      return names.sort((a, b) => a.length - b.length).slice(0, MAX_FILES_BESIDE_A_PARENT).map((name) => join(directory, name));
    } catch {
      return [];
    }
  });
}

// Nothing confined can make a socket in the folders macOS gives the user (temp, cache and the `0` beside
// them) but in its own, so every other one there is another program's. After the mode rules, because loopback allows every unix socket (BP-1345).
function userDirSocketRules(names: string[]): string[] {
  return [
    '(deny network-outbound (remote unix-socket (path-regex #"^/private/var/folders/[^/]+/[^/]+/[TC0]/")))',
    ...names.map((name) => `(allow network-outbound (remote unix-socket (subpath (param "${name}"))))`),
  ];
}

// Rules for a mode go in `modeRules`, never after the result: the tail must come last.
export function profileWith(names: string[], modeRules: string[] = []): string {
  return [profileFor(names), ...modeRules, ...userDirSocketRules(names), ...PROFILE_TAIL].join("\n");
}

/**
 * Wraps a spawn so it can only write under `writable`, or says why it cannot.
 *
 * Paths travel as `-D` parameters rather than as text inside the profile: a directory name
 * containing a quote would otherwise close the string it sits in and append rules of its own.
 */
export function confine(command: string, args: string[], options: ConfineOptions): Confinement {
  // Held to SANDBOX_COMMAND's rule, confined or not (BP-733)
  if (!isAbsolute(command)) {
    return { refusal: `refusing to run ${JSON.stringify(command)} by name on PATH: confine needs its absolute path` };
  }
  if (unconfinedAgentAllowed(options.env)) return { command, args };

  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") return { refusal: UNCONFINED_REASON };

  if (options.writable.length === 0) {
    return { refusal: "refusing to confine an agent with no writable path: it could not even edit the worktree" };
  }

  const lstat = options.lstat ?? lstatSync;
  const resolved: string[] = [];
  for (const entry of options.writable) {
    if (typeof entry !== "string") {
      const replaced = dirReplaced(entry, lstat);
      if (replaced) {
        return { refusal: `refusing to confine the agent to ${entry.path}: ${replaced} since it was created`, replaced };
      }
      resolved.push(entry.path);
      continue;
    }
    try {
      // Seatbelt matches the resolved path, so an unresolved `/tmp/x` installs a rule for a
      // directory the kernel never sees — a profile that reads correctly and permits nothing.
      resolved.push(recordDir(entry, options.realpath ?? realpathSync, lstat).path);
    } catch (error) {
      return { refusal: `cannot confine the agent to ${entry}: ${String(error)}` };
    }
  }

  const names = resolved.map((_, index) => `W${index}`);
  const homes = options.sealedHomes?.homes ?? [];
  const opensAHome = resolved.find((path) => homes.some((home) => directoryHolds(path, home)));
  if (opensAHome) return { refusal: `refusing to shut a home and leave ${opensAHome} open: it holds that home` };
  const homeNames = homes.map((_, index) => `H${index}`);
  const readable = options.sealedHomes ? [...resolved, ...options.sealedHomes.readable] : [];
  const readableNames = readable.map((_, index) => `R${index}`);
  const toTheProgram = options.sealedHomes ? linksOnTheWay(command) : [];
  if (!toTheProgram) return { refusal: `cannot start ${command}: its links loop, or there are more than ${MAX_LINKS} of them before the real file` };
  const links = [...toTheProgram, ...(options.sealedHomes?.walked ?? []).flatMap((path) => linksOnTheWay(path) ?? [])]
    .filter((link) => homes.some((home) => directoryHolds(home, link)));
  const ancestors = [...new Set([...ancestorsUnder(homes, [...readable, ...links]), ...links])];
  const ancestorNames = ancestors.map((_, index) => `A${index}`);
  const beside = filesBeside(ancestorsUnder(homes, resolved));
  const besideNames = beside.map((_, index) => `F${index}`);
  const modeRules = [
    ...(options.network === "loopback" ? LOOPBACK_ONLY : []),
    ...(options.sealedHomes ? sealedHomeRules(homeNames, readableNames, ancestorNames, besideNames, names, !!options.sealedHomes.keychain) : []),
  ];
  return {
    command: SANDBOX_COMMAND,
    args: [
      "-p",
      profileWith(names, modeRules),
      ...names.flatMap((name, index) => ["-D", `${name}=${resolved[index]}`]),
      ...homes.flatMap((home, index) => ["-D", `H${index}=${home}`]),
      ...readable.flatMap((path, index) => ["-D", `R${index}=${path}`]),
      ...ancestors.flatMap((path, index) => ["-D", `A${index}=${path}`]),
      ...beside.flatMap((path, index) => ["-D", `F${index}=${path}`]),
      command,
      ...args,
    ],
  };
}

export function confineTool(
  tool: ResolvedTool,
  path: string,
  args: string[],
  options: ConfineOptions
): Confinement {
  if (!isAbsolute(path)) return { refusal: unresolvedToolReason(tool) };
  return confine(path, args, options);
}
