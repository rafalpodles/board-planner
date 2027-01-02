const REDACTED = "[redacted]";

// A credential in a URL's userinfo is not a token shape, it is a position — so it is redacted by
// where it sits, not by what it looks like. gh pr create against a credential-bearing remote puts
// one straight into the PR url, and the host stays visible because that is the diagnostic part.
// Any scheme, not only http(s): the agent has Read over the disk with HOME set, and
// mongodb://user:pass@host walked past an https?-anchored pattern (BP-306).
// The scheme is length-bounded, not open-ended: `[a-z][a-z0-9+.-]*` restarts at every character
// of a long summary and scans forward before failing, which is quadratic and timed out the
// runaway-summary test at 30k characters.
const URL_USERINFO = /([a-z][a-z0-9+.-]{0,15}:\/\/)[^\s/@]+@/gi;

// Every alternative carries its own minimum length. A bare `sk-` matches `task-service`,
// `risk-based` and `disk-usage`, and dropping the line it sits on would delete the single most
// informative line a gate rejection has — so only the match is replaced.
//
// Deliberately no \b anchor. It would stop `disk-ant-collector-...` being eaten mid-word, but it
// would also stop matching a secret glued straight to preceding word characters — and truncation
// upstream can create exactly that glue. The sk-ant- lookaheads get both properties instead: a real
// key carries a digit and a capital, kebab-case English does not. They are bounded, because a run of
// `sk-ant-` would otherwise be scanned to its end from every one of them.
const SECRET = new RegExp(
  [
    "[Bb]earer\\s+[A-Za-z0-9._~+/-]{20,}",
    // Kept although the app no longer accepts Basic: base64 hides every other pattern here, and
    // older logs and third-party output still carry it
    "[Bb]asic\\s+[A-Za-z0-9+/=]{16,}",
    "github_pat_[A-Za-z0-9_]{50,}",
    // gho_ is what `gh auth login` stores and delivery.ts forwards GH_TOKEN into gh
    "gh[pousr]_[A-Za-z0-9]{36,}",
    // The cookie name and its value, so the header name stays as the diagnostic part. Redacted by
    // position, so a session value that is not a cps_ shape (truncated, legacy) still goes.
    "(?:__Host-)?bp_session=[^;\\s]+",
    // The group is OPTIONAL and keeps its w branch on purpose: making it mandatory, or dropping w,
    // stops scrubbing cp_ (api tokens) and cpw_ (worker credentials). cpe_ is this worker's own
    // enrolment token, which it can read off its own disk and quote into a summary.
    "cp(?:w|s|e|d|at|rt|ac|ct|c)?_[a-fA-F0-9]{32,}",
    "sk-or-v1-[a-fA-F0-9]{32,}",
    "sk-ant-(?=[\\w-]{0,200}\\d)(?=[\\w-]{0,200}[A-Z])[\\w-]{20,}",
    // What an agent with Read and HOME finds on a developer's disk, rather than what this
    // codebase mints — ~/.aws, ~/.ssh and a GitLab checkout are all in reach (BP-306)
    "AKIA[0-9A-Z]{16}",
    "ASIA[0-9A-Z]{16}",
    "glpat-[A-Za-z0-9_-]{20,}",
    // What sits in the checkout the agent is told to work in, not only on the disk around it (BP-324)
    "sk-proj-[A-Za-z0-9_-]{20,}",
    // The login a Codex run is handed a copy of (BP-987): three-part JWTs (anchored and bounded, because
    // a run of `eyJ` would otherwise restart the scan at every one of them), and the same fields as
    // JSON where a token is not a JWT (the refresh token is opaque)
    "(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,16384}\\.[A-Za-z0-9_-]{10,16384}\\.[A-Za-z0-9_-]{10,16384}",
    '"?(?:refresh|access|id)_token"\\s*:\\s*"[^"]{20,}"',
    "hooks\\.slack\\.com/(?:services|workflows|triggers)/[A-Za-z0-9/_-]{20,}",
    "(?:discord|discordapp)\\.com/api/webhooks/\\d+/[A-Za-z0-9_-]{20,}",
  ].join("|"),
  "g"
);

// By position like bp_session=, where a line (or a diff or list line) starts with it: mid-line it is code
const ENV_ASSIGNMENT =
  /^([ \t]*(?:[-+*>][ \t]*)?(?:export[ \t]+)?(?:[A-Z0-9_]{0,64}_)?(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|PWD|CREDENTIALS?))[ \t]*=(?!=)[ \t]*("[^"\n]*"|'[^'\n]*'|[^\s"']*)/gm;

// A private key is a block, not a token: redacting the header alone leaves the body, and the
// body is the secret. Each ends at the first END, so two keys in one text do not merge into one.
// The last dashes are only looked at, since the next marker can begin with them.
const KEY_MARKER = /-----(BEGIN|END) [A-Z0-9 ]*PRIVATE KEY(?=-----)/g;
const DASHES = 5;

const CONTROL = /\u001b\][^\u0007\u001b\n]*(?:\u0007|\u001b\\)|(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b[()#][A-Z0-9]/g;

/** Not Node's `stripVTControlCharacters`: that takes every line between the start of a title and its end. */
export const withoutControl = (text: string): string => text.replace(CONTROL, "");

const LINES_TO_A_BODY = 5;

/** Whether what follows a BEGIN with no END may be a key: a run of base64 in the rest of its line or soon after. */
function mayBeKey(after: string): boolean {
  const plain = withoutControl(after).replaceAll("\\/", "/").replace(/\\u002b/gi, "+");
  const [rest, ...lines] = plain.split("\n");
  return [rest, ...lines.filter((line) => line.trim()).slice(0, LINES_TO_A_BODY)].some((line) => /[A-Za-z0-9+/=]{32}/.test(line));
}

/** `cut` says at which ends the text may have lost the other half of a key. */
function withoutKeys(text: string, cut: { start: boolean; end: boolean } = { start: false, end: false }): string {
  let kept = "";
  let from = 0;
  let begun: { at: number; end: number }[] = [];
  let first = true;
  for (const { 0: marker, 1: side, index } of text.matchAll(KEY_MARKER)) {
    const end = index + marker.length + DASHES;
    if (side === "BEGIN") begun.push({ at: index, end });
    else if (first && cut.start) begun = [{ at: 0, end: 0 }];
    first = false;
    if (side === "BEGIN" || begun.length === 0) continue;
    kept += text.slice(from, begun[0].at) + REDACTED;
    from = end;
    begun = [];
  }
  if (!cut.end) return kept + text.slice(from);
  for (const [n, { at, end }] of begun.entries()) {
    kept += text.slice(from, at) + REDACTED;
    if (mayBeKey(text.slice(end, begun[n + 1]?.at))) return kept;
    from = end;
  }
  return kept + text.slice(from);
}

export function scrub(text: string): string {
  return scrubPatch(text).replace(ENV_ASSIGNMENT, `$1=${REDACTED}`);
}

// For a diff someone accepts: it is pushed as written, so it must be shown as written
export function scrubPatch(text: string): string {
  return withoutKeys(text)
    .replace(URL_USERINFO, `$1${REDACTED}@`)
    .replace(SECRET, REDACTED);
}

/** The output of a program that may have been stopped in the middle of a key. */
export const scrubOutput = (output: string): string => scrub(withoutKeys(output, { start: false, end: true }));

const BEFORE_THE_END = 50_000;

const NOT_SHOWN = "[the end of the output is not shown, as it may be part of a secret]";

/** The end of an output. Scrubbed before it is cut, and read from far enough back that no half of a secret is left. */
export function scrubbedTail(output: string, limit: number): string {
  const whole = output.length <= limit + BEFORE_THE_END;
  const near = whole ? output : output.slice(-(limit + BEFORE_THE_END)).replace(/^\s*\S*/, "");
  const tail = scrub(withoutKeys(near, { start: !whole, end: true })).slice(-limit);
  return tail.trim() || !output.trim() ? tail : NOT_SHOWN;
}
