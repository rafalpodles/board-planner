"use client";

import { useEffect, useRef, useState } from "react";
import { useApi } from "@/hooks/use-api";
import { HELD_LOOK, useSeen } from "@/hooks/use-seen";
import { useToast } from "@/components/ui/Toast";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { SectionLabel } from "@/components/tasks/detail/atoms";
import { ApiTaskDecision, TaskDecisionState } from "@/types";

interface DecisionPanelProps {
  projectId: string;
  taskId: string;
  decision?: ApiTaskDecision;
  onAnswered: () => void;
  canAnswer?: boolean;
  /** Told of an answer that was recorded, or of why it was not, in place of the toast */
  onSettled?: (refusal: unknown) => void;
  /** Inside a row that already says it is a refused change */
  inRow?: boolean;
  /** The list it is in has changed a moment ago, so a button may have moved under the hand */
  held?: boolean;
}

/** What the panel calls a machine the fleet no longer names. */
const FALLBACK_MACHINE = "that machine";

/** A machine quiet for longer than this has probably not heard, and may never. */
const PRESUMED_GONE_MS = 10 * 60_000;

/** How often the machine is asked what became of the verdict. */
const WAITING_POLL_MS = 10_000;

/**
 * And how often once it has gone quiet. Backed off rather than stopped: the poll is the only thing
 * that refreshes the record, so stopping freezes `workerLastSeenAt` too and the panel can never
 * learn that the machine came back — leaving "waiting for the machine to push it" over a pull
 * request that is already open. Ten minutes of silence is also not death: this repository's own
 * rule is that staleness is not judged by silence, and the execution lease is two hours.
 */
const QUIET_POLL_MS = 60_000;

/**
 * What accepting actually consents to, and the panel says it rather than implying otherwise.
 *
 * The first draft of this design claimed that for a Dockerfile or a package.json, accepting means
 * "push it so I can read it in a pull request", and that nothing executes until somebody merges.
 * That is false here: `.github/workflows/ci.yml` is `on: push` with no branch filter and runs
 * `npm ci` without `--ignore-scripts`, so the push alone is the trigger. The decision was to keep
 * the button and make the label honest — including whose name it spends.
 */
function acceptWarning(machine: string): string {
  /*
   * Three short sentences rather than one long one, and "whichever account … pushes as" rather
   * than a name.
   *
   * Two earlier drafts of this sentence were false. "Your own GitHub identity" is wrong because
   * the push happens on the machine, under the token `githubIdentityToken()` resolves there — and
   * an instance admin may be answering for a machine that is not theirs. "Its owner's account" is
   * wrong too: that function returns the account pinned in the machine's own `github.json`, and a
   * machine with nothing pinned falls through to whichever account `gh` has active. The board's
   * record of who owns the machine does not decide it.
   */
  return [
    "Accepting pushes this commit to the task's pull request, or opens one.",
    `The push goes out as whichever GitHub account ${machine} pushes as, not necessarily yours.`,
    "It runs this repository's CI on the change, and does not merge it.",
  ].join(" ");
}

/**
 * Giving up is not the quiet option it reads as. `sweepMarkers` treats a decision that has left the
 * live list exactly as it treats a declined one: the worktree goes. So the button says so and asks,
 * the way the board's forced move does — the difference between this and Decline is who is expected
 * to come back, not what happens to the work.
 *
 * Three sentences rather than one, because giving up means three different things. On `pending` the
 * answer was never given. On `accepted` it was, and the machine may be pushing right now — a person
 * who got impatient is racing a push that may already have succeeded, and one message saying "stops
 * waiting for an answer" would be simply false there.
 */
function abandonWarning(state: TaskDecisionState, machine: string): string {
  /*
   * What giving up actually does is settle the record, so the task stops waiting. The DELETION is
   * the machine's: `sweepMarkers` removes the worktree on the poll that finds the decision no
   * longer live. Which means the promise "the worktree is deleted" is least true in the case this
   * button is named for — a machine that is not coming back never polls, and its checkout stays
   * where it is.
   */
  // The fallback, capitalised for the one position that starts a sentence — and ONLY the fallback.
  // Transforming whatever `workerName` holds was the first shape of this fix and it mangled the
  // real thing instead: a machine called `e2e-macbook-pro` came out as `E2e-macbook-pro`.
  const sentenceStart = machine === FALLBACK_MACHINE ? "That machine" : machine;
  const after = `The task stops waiting. ${sentenceStart} removes the worktree on its next poll, so if it is really gone the worktree stays on that machine until somebody removes it.`;
  if (state === "accepted") {
    return `This change was accepted and ${machine} may be pushing it right now. Giving up does not undo a push that has already landed; check for a pull request before you do. ${after}`;
  }
  if (state === "declined") {
    return `This change was declined and ${machine} is removing it. Giving up stops waiting for it to confirm. ${after}`;
  }
  // `refused` and `failed`: somebody DID answer — the panel says "Accepted by …" two lines above
  // the button — and the push is what did not work. Falling through to the `pending` sentence told
  // them nobody had answered a change they had accepted themselves.
  if (state === "refused" || state === "failed") {
    return `This change was accepted and the push did not go through. Giving up abandons the retry rather than the question. ${after}`;
  }
  return `Nobody has answered this change, and giving up is not an answer; it withdraws the question. ${after}`;
}

const HEADLINE: Record<TaskDecisionState, string> = {
  pending: "A change is waiting for you",
  accepted: "Accepted, waiting for the machine to push it",
  declined: "Declined, waiting for the machine to remove it",
  abandoned: "Given up on",
  delivered: "Pushed, and a pull request is open",
  refused: "The machine could not push it",
  failed: "The push did not finish",
  discarded: "Declined, and the work was removed",
  superseded: "Superseded by a later run on this task",
};

/** The states a person still has something to say about. */
const ANSWERABLE: TaskDecisionState[] = ["pending", "refused", "failed"];
const LIVE: TaskDecisionState[] = ["pending", "accepted", "declined", "refused", "failed"];
/** Waiting on the machine rather than on a person. */
const WITH_THE_MACHINE: TaskDecisionState[] = ["accepted", "declined"];

/** What the person whose name sits at the foot of the panel actually did. */
const ANSWERED_BY: Record<TaskDecisionState, string> = {
  pending: "Last answered by",
  accepted: "Accepted by",
  delivered: "Accepted by",
  refused: "Accepted by",
  failed: "Accepted by",
  declined: "Declined by",
  discarded: "Declined by",
  abandoned: "Given up by",
  superseded: "Last answered by",
};

/**
 * Where a link goes, for a reader to judge — and "" for a url this cannot read.
 *
 * The panel drops the link rather than labelling it unverifiable: the whole reason the host is in
 * the visible text is that the url is worker-supplied, and an anchor reading "an unknown host" is
 * the one shape that asks somebody to click without telling them where.
 */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/**
 * What the quiet-machine warning may add, named for the buttons that are actually on screen.
 *
 * The sentence used to be one string on every answerable state, and matched only one of them:
 * Decline is gated to `pending` (so on `refused`/`failed` it named a button that is not there),
 * Accept is gated on `acceptable` (so on an unacceptable record it named a button that is not
 * there), and where Accept IS there outside `pending` it reads "Try again", so "accepting" named
 * a verb nothing offers.
 */
function waitsForTheMachine(state: TaskDecisionState, acceptable: boolean): string {
  if (!ANSWERABLE.includes(state)) return "";
  if (state === "pending") {
    return acceptable
      ? " Accepting and declining both wait for it; giving up does not."
      : " Declining waits for it; giving up does not.";
  }
  // `refused`/`failed` with `acceptable: false` is unreachable — a record only leaves `pending`
  // through a verdict, and both the route and `recordVerdict`'s pin refuse one on an unacceptable
  // record. The branch is here so the four cases are exhaustive; it deliberately has no test,
  // because nothing can produce the state it answers.
  return acceptable ? " Trying again waits for it; giving up does not." : "";
}

/** With the commit it asks about: the record can be replaced behind an open dialog */
type Asking = { what: "accept" | "abandon"; commit: string } | null;

export function DecisionPanel({ projectId, taskId, decision, onAnswered, canAnswer = true, onSettled, inRow = false, held = false }: DecisionPanelProps) {
  const api = useApi();
  const { toast } = useToast();
  const [busy, setBusy] = useState<"accept" | "decline" | "abandon" | null>(null);
  const [asking, setAsking] = useState<Asking>(null);
  const askingSeen = useSeen(asking ? `${asking.what} ${asking.commit}` : "");
  // Held in state rather than read at render time, so the ten-minute mark can arrive while
  // somebody is looking at the panel rather than only when they reload it.
  const [now, setNow] = useState(() => Date.now());
  const patchRef = useRef<HTMLPreElement>(null);
  const [patchScrolls, setPatchScrolls] = useState(false);

  const state = decision?.state;
  const lastSeen = decision?.workerLastSeenAt;
  // One clock for both, read from state: `Date.now()` here and `now` below would agree only by
  // the accident of the tick that happens to precede this render.
  const quietFor = lastSeen ? now - Date.parse(lastSeen) : Number.POSITIVE_INFINITY;
  const quiet = quietFor > PRESUMED_GONE_MS;
  /** Whether anybody else is still expected to act. */
  const waiting = state !== undefined && WITH_THE_MACHINE.includes(state);
  const isLive = state !== undefined && LIVE.includes(state);
  /**
   * And whether to ask the server anything.
   *
   * The two states the machine is acting in, plus any live state where the panel is CLAIMING the
   * machine has gone. `workerLastSeenAt` arrives only as a prop, so on `pending`, `refused` and
   * `failed` nothing refetched it: the warning appeared correctly once the clock passed ten
   * minutes and could then never clear, over a machine that had come back — while sitting beside
   * the Accept and Decline buttons it argues against pressing.
   */
  const polls = waiting || (isLive && quiet);

  /**
   * The task screen does not poll, so without this the panel stays on "waiting for the machine to
   * push it" for ever: the pull request, the refusal and the error all arrive on a reload nobody
   * knows to do.
   */
  /**
   * The clock, on its own, for every live state.
   *
   * `presumedGone` covers all of `LIVE`, but only `accepted`/`declined` poll — so on `pending`,
   * `refused` and `failed` the warning was frozen at whatever it said when the panel mounted: a
   * machine going quiet while somebody read the diff was never announced, and one that came back
   * never cleared. `pending` is the state that most needs it, since whether the machine is coming
   * back is the whole of what separates Decline from Give up.
   */
  useEffect(() => {
    if (!isLive) return;
    const timer = setInterval(() => setNow(Date.now()), QUIET_POLL_MS);
    return () => clearInterval(timer);
  }, [isLive]);

  useEffect(() => {
    if (!polls) return;
    let live = true;
    const timer = setInterval(() => {
      setNow(Date.now());
      // The narrow read, not the whole task: the task-detail route selects the patch, which is up
      // to 220 KB and never changes. A full reload happens only once the answer actually moves.
      void api
        .get(`/api/projects/${projectId}/tasks/${taskId}/decision`)
        .then((body: { decision?: { state?: string; workerLastSeenAt?: string | null } | null }) => {
          if (!live || !body?.decision?.state) return;
          // Liveness as well as the state. The read already carries `workerLastSeenAt`, and
          // without this the panel goes on saying "may never see this" over a machine that came
          // back and is mid-push, because the state has not moved yet.
          // Only out of quiet. `touchWorker` moves `lastSeenAt` on every heartbeat, which is
          // every thirty seconds by default — so comparing the value alone reloaded three
          // endpoints twice a minute over a machine that was never anything but healthy. While
          // the machine is not quiet a fresher timestamp changes nothing on screen: `presumedGone`
          // is its only reader.
          const seen = body.decision.workerLastSeenAt;
          const cameBack = quiet && Boolean(seen) && seen !== lastSeen;
          if (body.decision.state !== state || cameBack) onAnswered();
        })
        .catch(() => {
          // A poll that cannot reach the server says nothing; the next one tries again.
        });
    }, quiet ? QUIET_POLL_MS : WAITING_POLL_MS);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [polls, quiet, onAnswered, api, projectId, taskId, state, lastSeen]);

  // A scroll region is only a reading surface if a keyboard can reach it, and only worth a tab
  // stop when there is something to scroll to.
  useEffect(() => {
    const element = patchRef.current;
    if (!element) return;
    const measure = () => setPatchScrolls(element.scrollHeight > element.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [decision?.patch]);

  if (!decision || !state) return null;

  /**
   * Across every live state, not only the two the machine is acting in.
   *
   * The first round of review had this the other way round — noise on a record waiting for a
   * person. It is the opposite: on `pending` the panel offers Decline and Give up side by side,
   * both saying "delete", and the only thing separating them is whether that machine is coming
   * back. Withholding the one fact that answers that made the advice unactionable exactly where
   * the choice is made.
   */
  const presumedGone = LIVE.includes(state) && quiet;
  const canAccept = ANSWERABLE.includes(state) && decision.acceptable;

  const asked = decision;
  const asks = (what: "accept" | "abandon") => asking?.what === what && asking.commit === asked.commit;
  const ask = (what: "accept" | "abandon") => () => !held && setAsking({ what, commit: asked.commit });

  async function answer(verdict: "accept" | "decline" | "abandon") {
    setBusy(verdict);
    try {
      await api.post(`/api/projects/${projectId}/tasks/${taskId}/decision`, { verdict, commit: asked.commit });
      onSettled?.(null);
      onAnswered();
    } catch (error) {
      if (onSettled) onSettled(error);
      else toast(error instanceof Error ? error.message : "Could not record that", "error");
      // Reloaded on the way out too. The verdict is pinned to the record this screen read, so a
      // refusal means what is on screen is not what is there any more — the patch, the file list
      // and the buttons all belong to a decision that has been answered or replaced. Leaving them
      // up gives somebody a live Accept button over a change that no longer exists.
      onAnswered();
    } finally {
      setBusy(null);
      setAsking(null);
    }
  }

  return (
    <section className="flex flex-col gap-3" data-testid="decision-panel">
      {!inRow && <SectionLabel>Refused Change</SectionLabel>}

      {/* bg-bg-card, not bg-bg-input: the two chips below use bg-bg-hover, which is the SAME colour
          as bg-bg-input in both themes, and text-danger falls to 3.74:1 on it. */}
      <div className={`flex flex-col gap-3 ${inRow ? "" : "rounded-lg border border-border bg-bg-card p-4"}`}>
        {/* One live region across every state, so a verdict's outcome is announced rather than
            silently replacing the headline — the shape the autosave status already uses. */}
        <div role="status" aria-live="polite" className="flex flex-col gap-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span className="font-medium" data-testid="decision-headline">
              {HEADLINE[state]}
            </span>
            <span className="text-sm text-text-muted">
              · the <strong>{decision.gate}</strong> gate, at{" "}
              <code data-testid="decision-commit">{decision.commit.slice(0, 12)}</code>
            </span>
          </div>

          {decision.error && (
            <p className="text-sm text-danger" data-testid="decision-error">
              The machine reported: {decision.error}
            </p>
          )}

          {/* Accept and abandon announce themselves through ConfirmDialog's own loading label;
              decline has no dialog, so its only feedback was a word on a button that had just
              left the tab order. */}
          {busy === "decline" && <span className="sr-only">Declining…</span>}
        </div>

        {/* Only while it is true. Once the record is settled the headline says what happened, and
            this paragraph would contradict it — "the branch was not pushed" under "Pushed". */}
        {state === "pending" && (
          <p className="text-sm text-text-muted" data-testid="decision-where-the-work-is">
            The branch was not pushed, on purpose: what it carries is exactly what the gate refused.
            The work is in a worktree on{" "}
            <strong>{decision.workerName || FALLBACK_MACHINE}</strong>.
          </p>
        )}

        {presumedGone && (
          <p className="text-sm text-warning" data-testid="decision-machine-quiet">
            {/* A worker document with no `lastSeenAt` is a machine that has never checked in, and
                it reached here as `new Date(null)` — "has not been heard from since 01/01/1970",
                on the panel whose whole subject is whether anybody is coming back. */}
            {decision.workerName || "That machine"}{" "}
            {decision.workerLastSeenAt
              ? `has not been heard from since ${new Date(decision.workerLastSeenAt).toLocaleString()}`
              : "has never been heard from"}
            . It may never see this.
            {waitsForTheMachine(state, decision.acceptable)}
          </p>
        )}

        {/* Keyed on the COUNT, not the list. An empty list is indistinguishable from a list that
            was never fetched, and that is not hypothetical: the read that serves this panel stopped
            asking for the paths, and the section did not degrade — it vanished, silently, for seven
            review rounds. A count with nothing to show it against is loud. */}
        {decision.protectedFileCount > 0 && (
          <div className="text-sm">
            <div className="text-text-muted" id="decision-protected-label">
              What tripped the gate:
            </div>
            {decision.protectedFiles.length === 0 ? (
              <div className="mt-1 text-text-muted" data-testid="decision-protected-unlisted">
                {decision.protectedFileCount} protected{" "}
                {decision.protectedFileCount === 1 ? "file" : "files"}, not listed on this record.
              </div>
            ) : (
            <ul
              className="mt-1 flex flex-wrap gap-1.5"
              aria-labelledby="decision-protected-label"
              data-testid="decision-protected-files"
            >
              {decision.protectedFiles.map((file) => (
                <li key={file} className="rounded bg-bg-hover px-1.5 py-0.5 font-mono text-xs">
                  {file}
                </li>
              ))}
              {/* The list is bounded; the count is not. Silently showing five hundred of seven
                  hundred would make "what tripped the gate" smaller than what did. */}
              {decision.protectedFileCount > decision.protectedFiles.length && (
                <li className="px-1.5 py-0.5 text-xs text-text-muted">
                  and {decision.protectedFileCount - decision.protectedFiles.length} more
                </li>
              )}
            </ul>
            )}
          </div>
        )}

        {/* The sentence people get wrong — the gate's hits are a subset — but only where accepting
            is on offer, or it promises a button that is not there. */}
        {canAccept && (
          <div className="text-sm text-text-muted" data-testid="decision-file-count">
            {/* Named for the button that is actually on screen: in the retry states it says
                "Try again", and "Accepting pushes…" points at a verb nothing offers. */}
            {state === "pending" ? "Accepting" : "Trying again"} pushes the whole commit:{" "}
            {decision.fileCount} {decision.fileCount === 1 ? "file" : "files"}.
          </div>
        )}

        {/* Same reasoning as the list above, on the surface the feature exists for: a record whose
            patch was not selected renders with a headline, a file count, the gate's hits and an
            "Accept and push" button, and no diff — and nothing on the page says the diff is
            missing rather than empty. Somebody would be consenting to a change the page never
            showed them. Accept is not suppressed: `acceptable` is the server's word on that. */}
        {!decision.patch && (
          <p className="text-sm text-warning" data-testid="decision-patch-missing">
            The change itself is not on this record.
          </p>
        )}

        {decision.patch && (
          <pre
            ref={patchRef}
            // Scrollable, so it has to be reachable: this is the feature's primary reading surface
            // and the app hides every scrollbar globally, which leaves a wheel the only way in.
            // Wrapped rather than scrolled sideways, for the same reason.
            tabIndex={patchScrolls ? 0 : undefined}
            role={patchScrolls ? "region" : undefined}
            // With the role: a name on a role-less element is ignored by some assistive technology
            // and suppresses the content in others.
            aria-label={patchScrolls ? "The refused change" : undefined}
            className="focus-ring max-h-96 overflow-auto whitespace-pre-wrap break-words rounded border border-border bg-bg p-3 text-xs leading-relaxed"
            data-testid="decision-patch"
          >
            {decision.patch}
          </pre>
        )}

        {!canAnswer && decision.canDecide && LIVE.includes(state) && (
          <p className="text-sm text-text-muted" data-testid="decision-role-cannot">
            Your role on this board does not let you answer this. A board owner can change it.
          </p>
        )}

        {!decision.acceptable && ANSWERABLE.includes(state) && (
          <p className="text-sm text-warning" data-testid="decision-unacceptable">
            This one cannot be accepted here: {decision.unacceptableReason}
          </p>
        )}

        {/* A url the panel cannot read is shown and not offered. Dropping the anchor is right —
            nobody should be asked to click an unknown host — but dropping the FACT leaves a record
            headlined "Pushed, and a pull request is open" with no address and no explanation, and
            the person cannot reach or even read the thing the headline names. */}
        {decision.prUrl && !hostOf(decision.prUrl) && (
          <p className="text-sm text-text-muted" data-testid="decision-pr-unreadable">
            The machine reported this pull request, and its address was not one this page
            recognises, so it is not offered as a link:{" "}
            <code className="break-all text-xs">{decision.prUrl}</code>
          </p>
        )}

        {/* Readable, and not this project's repository. Shown for the same reason as the branch
            above and withheld as a link for a different one: the address is a real one somewhere,
            and a rename or a fork is the innocent version of it (BP-604). */}
        {decision.prUrl && hostOf(decision.prUrl) && !decision.prUrlNamesRepo && (
          <p className="text-sm text-text-muted" data-testid="decision-pr-elsewhere">
            {/* Not "on <host>, which is not this project's repository", and not a flat claim that
                it is somebody else's either: the check reads owner and repository as well as host,
                and it answers no to a url of any shape it does not recognise — `?w=1` on the end
                of the project's own pull request included. What the panel knows is that it could
                not confirm this one, which is also the reason it is shown at all. */}
            The machine reported this pull request, and this is not an address that could be
            confirmed as the project&apos;s repository, so it is not offered as a link:{" "}
            <code className="break-all text-xs">{decision.prUrl}</code>
          </p>
        )}

        {decision.prUrl && hostOf(decision.prUrl) && decision.prUrlNamesRepo && (
          <a
            className="text-sm text-primary underline"
            href={decision.prUrl}
            title={decision.prUrl}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="decision-pr"
          >
            {/* The host, visibly. The url is worker-supplied and its shape is checked but its
                host is not, and a clipped url in a tooltip is invisible on a touch screen and to
                a screen reader — which is where somebody would have noticed an odd one. */}
            Open the Pull Request on {hostOf(decision.prUrl)}
          </a>
        )}

        {decision.decidedAt && (
          <div className="text-xs text-text-muted" data-testid="decision-decided-by">
            {/* With the verb. A bare name and date above the buttons reads as the assignee. A time with
                nobody beside it is an answer by an account that has since been deleted. */}
            {ANSWERED_BY[state]}{" "}
            {decision.decidedBy
              ? decision.decidedBy.fullName || decision.decidedBy.username
              : "Deleted user"}{" "}
            ·{" "}
            {new Date(decision.decidedAt).toLocaleString()}
          </div>
        )}

        {decision.canDecide && LIVE.includes(state) && (
          <div className="flex flex-wrap gap-2">
            {canAccept && (
              // danger, not primary: primary reads as recommended, and this is the one action on
              // the panel that executes the agent's change somewhere.
              <Button
                variant="danger"
                size="sm"
                className={HELD_LOOK}
                onClick={ask("accept")}
                aria-disabled={held || undefined}
                disabled={busy !== null}
              >
                {state === "pending" ? "Accept and Push" : "Try Again"}
              </Button>
            )}
            {state === "pending" && (
              // No confirm: the label already says what it does, and saying no to a change a gate
              // refused is the outcome this panel exists to make easy.
              <Button
                variant="secondary"
                size="sm"
                className={HELD_LOOK}
                onClick={() => !held && answer("decline")}
                aria-disabled={held || undefined}
                disabled={busy !== null}
              >
                {busy === "decline" ? "Declining…" : "Decline"}
              </Button>
            )}
            <Button
              variant="secondary"
              size="sm"
              className={HELD_LOOK}
              onClick={ask("abandon")}
              aria-disabled={held || undefined}
              disabled={busy !== null}
            >
              Give Up
            </Button>
          </div>
        )}

        {!decision.canDecide && LIVE.includes(state) && (
          <p className="text-xs text-text-muted" data-testid="decision-not-yours">
            Only {decision.workerName || FALLBACK_MACHINE}&apos;s owner, or an admin, can
            answer this.
          </p>
        )}
      </div>

      <ConfirmDialog
        open={asks("accept")}
        held={inRow && !askingSeen}
        onClose={() => setAsking(null)}
        onConfirm={() => answer("accept")}
        title="Accept This Change?"
        message={acceptWarning(decision.workerName || FALLBACK_MACHINE)}
        confirmLabel="Accept and Push"
        loadingLabel="Accepting…"
        loading={busy === "accept"}
      />

      <ConfirmDialog
        open={asks("abandon")}
        held={inRow && !askingSeen}
        onClose={() => setAsking(null)}
        onConfirm={() => answer("abandon")}
        title="Give Up on This Change?"
        message={abandonWarning(state, decision.workerName || FALLBACK_MACHINE)}
        confirmLabel="Give Up on It"
        loadingLabel="Giving up…"
        loading={busy === "abandon"}
      />
    </section>
  );
}
