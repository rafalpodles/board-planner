import { describe, expect, it } from "vitest";
import sift from "sift";
import type { IColumnRule, ILinkedPR } from "@/types";
import type { GivenApproval } from "./approval";
import {
  approvalAsked,
  asUnread,
  describeRuleChanges,
  judgeRules,
  missingText,
  needsPullRequest,
  parseColumnRules,
  PULL_REQUEST_RULES,
  ruleObstacle,
  sameRules,
  weakensRules,
  type RuleBoard,
  type RuledTask,
} from "./column-rules";
import { judgeHold, PERSON, refusalBody, UNATTENDED } from "./task-hold";

const COLUMNS = [
  { id: "todo", label: "To Do", role: "approved", order: 0 },
  { id: "review", label: "Review", role: "review", order: 1 },
  { id: "shipped", label: "Shipped", role: "done", order: 2 },
  { id: "dropped", label: "Dropped", role: "done", order: 3 },
] as RuleBoard["columns"];
const REPO = "https://github.com/acme/app";
const rule = (kind: IColumnRule["rule"], categories = ["Bug", "Feature"], column = "shipped"): IColumnRule => ({ column, rule: kind, categories });
const board = (rules: IColumnRule[], more: Partial<RuleBoard> = {}): RuleBoard => ({ columns: COLUMNS, repositoryUrl: REPO, columnRules: rules, ...more });
const pr = (over: Partial<ILinkedPR> = {}) =>
  ({ number: 7, url: `${REPO}/pull/7`, state: "merged", baseBranch: "main", ci: "success", ciPassed: true, updatedAt: new Date(1), ...over }) as ILinkedPR;
const task = (over: RuledTask = {}): RuledTask => ({ category: "Bug", linkedPRs: [pr()], checklist: [{ done: true }], ...over });
const ALL = [rule("merged"), rule("ci"), rule("checklist")];
const reasons = (rules: IColumnRule[], over: RuledTask, more: Partial<RuleBoard> = {}) =>
  judgeRules(board(rules, more), "shipped", task(over)).missing.map(({ rule: kind, reason }) => `${kind}:${reason}`);

describe("judgeRules", () => {
  it("lets in a task that has everything its column asks for", () => {
    expect(judgeRules(board(ALL), "shipped", task())).toMatchObject({ ruled: true, missing: [] });
  });

  it.each([
    ["no pull request", { linkedPRs: [] }, ["merged:no_pull_request", "ci:no_pull_request"]],
    ["a pull request of another repository", { linkedPRs: [pr({ url: "https://github.com/me/own/pull/7" })] }, ["merged:other_repository", "ci:other_repository"]],
    ["one merged into another branch", { linkedPRs: [pr({ baseBranch: "playground" })] }, ["merged:other_branch", "ci:other_branch"]],
    ["one whose target nobody read", { linkedPRs: [pr({ baseBranch: null })] }, ["merged:unread", "ci:unread"]],
    ["an open one", { linkedPRs: [pr({ state: "open" })] }, ["merged:not_merged"]],
    ["a closed one", { linkedPRs: [pr({ state: "closed" })] }, ["merged:closed", "ci:closed"]],
    ["red CI", { linkedPRs: [pr({ ci: "failure", ciPassed: false })] }, ["ci:ci_failed"]],
    ["running CI", { linkedPRs: [pr({ ci: "running", ciPassed: false })] }, ["ci:ci_running"]],
    ["a required check that never reported", { linkedPRs: [pr({ ci: "running", ciLabel: "gate", ciNotReported: true, ciPassed: false })] }, ["ci:ci_not_reported"]],
    ["a required check that never reported, whatever else passed", { linkedPRs: [pr({ ciNotReported: true })] }, ["ci:ci_not_reported"]],
    ["no CI", { linkedPRs: [pr({ ci: "none", ciPassed: false })] }, ["ci:ci_none"]],
    ["CI nobody read", { linkedPRs: [pr({ ci: "unknown", ciPassed: false })] }, ["ci:unread"]],
    ["green with nothing that passed", { linkedPRs: [pr({ ci: "success", ciPassed: false })] }, ["ci:ci_not_passed"]],
    ["CI where everything was skipped", { linkedPRs: [pr({ ci: "success", ciPassed: false, ciReadAt: new Date() })] }, ["ci:ci_not_passed"]],
    ["CI where the required check was skipped", { linkedPRs: [pr({ ci: "success", ciPassed: false, ciReadAt: new Date(), ciLabel: "unit" })] }, ["ci:ci_not_passed"]],
    ["an open criterion", { checklist: [{ done: true }, { done: false }, {}] }, ["checklist:unticked"]],
  ])("refuses %s", (_name, over, expected) => {
    expect(reasons(ALL, over)).toEqual(expected);
  });

  it("says which pull request and how many criteria, for a screen's own short words (BP-1255)", () => {
    const over = { linkedPRs: [pr({ state: "open", ci: "failure", ciPassed: false })], checklist: [{ done: true }, { done: false }, {}] };
    expect(judgeRules(board(ALL), "shipped", task(over)).missing).toMatchObject([
      { rule: "merged", pullRequest: 7 },
      { rule: "ci", pullRequest: 7 },
      { rule: "checklist", open: 2 },
    ]);
    expect(judgeRules(board(ALL), "shipped", task({ linkedPRs: [] })).missing[0]).not.toHaveProperty("pullRequest");
  });

  it("asks for the branch the board merges into, not one called main", () => {
    const develop = { worker: { policy: { baseBranch: "develop" } } };
    expect(reasons([rule("merged")], {}, develop)).toEqual(["merged:other_branch"]);
    expect(reasons([rule("merged")], { linkedPRs: [pr({ baseBranch: "develop" })] }, develop)).toEqual([]);
  });

  it("takes no pull request at all as the board's own when the board names no repository", () => {
    expect(reasons([rule("merged")], {}, { repositoryUrl: "" })).toEqual(["merged:other_repository"]);
  });

  it("wants one pull request to meet both rules, not two halves", () => {
    const merged = pr({ ci: "failure", ciPassed: false });
    const green = pr({ number: 8, url: `${REPO}/pull/8`, state: "open", updatedAt: new Date(2) });
    expect(reasons([rule("merged"), rule("ci")], { linkedPRs: [merged, green] })).toHaveLength(1);
    expect(reasons([rule("merged"), rule("ci")], { linkedPRs: [merged, green, pr({ number: 9, url: `${REPO}/pull/9` })] })).toEqual([]);
  });

  it("describes the pull request that is nearest, before one that was closed", () => {
    const closed = pr({ number: 9, url: `${REPO}/pull/9`, state: "closed", updatedAt: new Date(9) });
    const { missing } = judgeRules(board([rule("merged")]), "shipped", task({ linkedPRs: [closed, pr({ state: "open" })] }));
    expect(missing[0].text).toBe("its pull request #7 is not merged into main yet");
  });

  it("judges only a done column with rules, and only the categories a rule names", () => {
    const empty = task({ linkedPRs: [], checklist: [] });
    expect(judgeRules(board([rule("merged", ["Bug"], "review")]), "review", empty)).toMatchObject({ ruled: false, missing: [] });
    expect(judgeRules(board(ALL), "dropped", empty)).toMatchObject({ ruled: false, missing: [], filter: {} });
    expect(judgeRules(board([rule("merged", ["Bug"])]), "shipped", { ...empty, category: "Docs" })).toMatchObject({ ruled: true, missing: [] });
    expect(judgeRules({ columns: COLUMNS }, "shipped", empty)).toEqual({ ruled: false, missing: [], filter: {} });
  });

  describe("approved by a person", () => {
    const head = "a".repeat(40);
    const later = "b".repeat(40);
    const approval = (over: Partial<GivenApproval> = {}): GivenApproval => ({ pullRequest: "github.com/acme/app#7", url: `${REPO}/pull/7`, commit: head, approvedAt: new Date(1), ...over });
    const change = (over: Partial<ILinkedPR> = {}) => pr({ state: "open", headSha: head, ...over });

    it.each([
      ["nobody did", { linkedPRs: [change()], approvals: [] }, ["approved:not_approved"]],
      ["nobody asked who did", { linkedPRs: [change()] }, ["approved:not_approved"]],
      ["a commit came since", { linkedPRs: [change({ headSha: later })], approvals: [approval()] }, ["approved:approval_out_of_date"]],
      ["its latest commit is not known", { linkedPRs: [change({ headSha: null })], approvals: [approval()] }, ["approved:unread"]],
      ["it was closed", { linkedPRs: [change({ state: "closed" })], approvals: [approval()] }, ["approved:closed"]],
      ["it goes elsewhere", { linkedPRs: [change({ baseBranch: "playground" })], approvals: [approval()] }, ["approved:other_branch"]],
      ["the approval is of another one", { linkedPRs: [change()], approvals: [approval({ pullRequest: "github.com/acme/app#8", url: `${REPO}/pull/8` })] }, ["approved:not_approved"]],
      ["no pull request is linked", { linkedPRs: [], approvals: [approval()] }, ["approved:no_pull_request"]],
    ])("is not met when %s", (_when, over, expected) => {
      expect(reasons([rule("approved")], over as RuledTask)).toEqual(expected);
    });

    it.each([
      [{ linkedPRs: [change()] }, "nobody has approved its pull request #7 on this board: a person approves it on the task, under Linked Work"],
      [{ linkedPRs: [change({ headSha: later })], approvals: [approval()] }, "its pull request #7 was approved, and there are new commits since: a person approves it on the task, under Linked Work"],
      [{ linkedPRs: [change()], approvals: [approval({ baseBranch: "dev" })] }, "its pull request #7 was approved for going into dev, and it goes into main now: a person approves it on the task, under Linked Work"],
    ])("says what is missing and where a person gives it", (over, text) => {
      expect(judgeRules(board([rule("approved")]), "shipped", task(over as RuledTask)).missing.map((shortfall) => shortfall.text)).toEqual([text]);
    });

    it("says where a person gives it last, after everything else that is missing", () => {
      const { missing } = judgeRules(board([rule("approved"), rule("merged"), rule("checklist")]), "shipped", task({ linkedPRs: [change()], checklist: [{}] }));
      expect(missingText(missing)).toBe(
        "its pull request #7 is not merged into main yet, its one acceptance criterion is not ticked, and nobody has approved its pull request #7 on this board: a person approves it on the task, under Linked Work"
      );
    });

    it("says what a machine still misses while nobody has answered for the commit, and only where an approval is asked for", () => {
      const url = `${REPO}/pull/7`;
      const verdict = (rules: IColumnRule[], over: RuledTask = {}, state: ILinkedPR["state"] = "open", by?: { byPerson: boolean }) =>
        judgeRules(board(rules), "shipped", task({ linkedPRs: [change({ state, ciPassed: true })], approvals: [approval()], ...over }), by);
      const unconfirmed = { unconfirmed: true, missing: [{ rule: "approved", reason: "unread", text: "its pull request #7 was approved, and whether there are new commits since is not known", pullRequest: 7 }] };
      expect(verdict([rule("approved"), rule("ci")])).toMatchObject({ toAsk: url, ...unconfirmed });
      const asked = verdict([rule("approved")], { asked: [url] });
      expect(asked).toMatchObject(unconfirmed);
      expect(asked).not.toHaveProperty("toAsk");
      for (const sure of [verdict([rule("approved")], { asked: [url], confirmed: [url] }), verdict([rule("approved")], {}, "merged"), verdict([rule("ci")]), verdict([rule("approved")], {}, "open", { byPerson: true })]) {
        expect(sure.missing).toEqual([]);
        expect(sure).not.toHaveProperty("unconfirmed");
      }
      const unticked = verdict([rule("approved"), rule("checklist")], { checklist: [{}] });
      expect(unticked.missing.map((shortfall) => shortfall.rule)).toEqual(["checklist"]);
      expect(unticked).not.toHaveProperty("unconfirmed");
    });

    it.each([
      ["a task on its way there", {}, {}, true],
      ["one that is in it", {}, { status: "shipped" }, false],
      ["one in another done column", {}, { status: "dropped" }, true],
      ["a category the rule does not name", {}, { category: "Docs" }, false],
      ["no category", {}, { category: undefined }, false],
      ["another rule", { columnRules: [rule("merged")] }, {}, false],
      ["a column that is not done any more", { columnRules: [rule("approved", undefined, "review")] }, {}, false],
      ["a board with no rules", { columnRules: undefined }, {}, false],
    ])("asks for an approval or not: %s", (_what, over, of, asks) => {
      expect(approvalAsked({ ...board([rule("approved")]), ...over }, { category: "Bug", status: "review", ...of }) !== undefined).toBe(asks);
    });

    it("asks again in one of two columns that both want it", () => {
      const both = board([rule("approved"), rule("approved", undefined, "dropped")]);
      expect(approvalAsked(both, { category: "Bug", status: "dropped" })).toEqual([]);
    });

    it("names the pull requests of which one approved is enough: each would meet every other rule of that column", () => {
      const url = (number: number) => `${REPO}/pull/${number}`;
      const change7 = (over: Partial<ILinkedPR> = {}) => pr({ headSha: head, ...over });
      const linkedPRs = [
        change7(),
        change7({ number: 8, url: url(8), state: "open" }),
        change7({ number: 9, url: url(9), ci: "failure", ciPassed: false }),
        change7({ number: 10, url: url(10), baseBranch: "playground" }),
        change7({ number: 11, url: url(11), state: "closed" }),
        change7({ number: 12, url: url(12), headSha: null }),
        change7({ number: 13, url: url(13), ciDoubted: true }),
        change7({ url: "https://github.com/acme/other/pull/7" }),
      ];
      const asked = (rules: IColumnRule[]) => approvalAsked(board(rules), { category: "Bug", status: "review", linkedPRs });
      expect(asked([rule("approved")])).toEqual([url(7), url(8), url(9), url(13)]);
      expect(asked([rule("approved"), rule("merged"), rule("ci")])).toEqual([url(7)]);
      expect(asked([rule("approved"), rule("merged", undefined, "dropped")])).toEqual([url(7), url(8), url(9), url(13)]);
      for (const each of [7, 8, 9, 10, 11, 13]) {
        const link = linkedPRs.find(({ number, url: at }) => number === each && at === url(each))!;
        const given = { ...approval({ pullRequest: `github.com/acme/app#${each}`, url: url(each) }), baseBranch: link.baseBranch };
        const { missing } = judgeRules(board([rule("approved"), rule("merged"), rule("ci")]), "shipped", task({ linkedPRs, approvals: [given] }), { byPerson: true });
        expect(missing.length === 0, `#${each}`).toBe(each === 7);
      }
    });

    it("writes the number of a merge request as GitLab does, and says whose it is", () => {
      const mr = { ...change(), number: 12, provider: "gitlab" as const, url: "https://gitlab.com/acme/app/-/merge_requests/12" };
      const { missing } = judgeRules(board([rule("approved")], { repositoryUrl: "https://gitlab.com/acme/app" }), "shipped", task({ linkedPRs: [mr] }));
      expect(missing).toMatchObject([{ pullRequest: 12, provider: "gitlab", text: expect.stringContaining("nobody has approved its pull request !12 on this board") }]);
    });

    it("is met at the latest commit, merged or not", () => {
      expect(reasons([rule("approved")], { linkedPRs: [change()], approvals: [approval()], confirmed: [`${REPO}/pull/7`] })).toEqual([]);
      expect(reasons([rule("approved"), rule("merged")], { linkedPRs: [change({ state: "merged" })], approvals: [approval()] })).toEqual([]);
    });

    it("pins the write to the commit that was approved", () => {
      const { filter } = judgeRules(board([rule("approved")]), "shipped", task({ linkedPRs: [change()], approvals: [approval()] }));
      const still = (linkedPRs: ILinkedPR[]) => sift(filter as never)(task({ linkedPRs }) as never);
      expect(still([change()])).toBe(true);
      expect(still([change({ headSha: later })])).toBe(false);
    });

    it("asks GitHub again about everything but a person who has not approved it", () => {
      const missing = (over: RuledTask) => judgeRules(board([rule("approved")]), "shipped", task(over)).missing;
      const unread = { why: "GitHub did not answer", short: "GitHub did not answer", rules: PULL_REQUEST_RULES };
      const nobody = missing({ linkedPRs: [change()] });
      expect(needsPullRequest(nobody)).toBe(false);
      expect(asUnread(nobody, unread)).toEqual({ missing: nobody });
      const stale = missing({ linkedPRs: [change({ headSha: later })], approvals: [approval()] });
      expect(needsPullRequest(stale)).toBe(true);
      expect(asUnread(stale, unread).missing[0]).toMatchObject({ reason: "unread", known: "approval_out_of_date", pullRequest: 7 });
      const withMerge = judgeRules(board([rule("merged"), rule("approved")]), "shipped", task({ linkedPRs: [change()] })).missing;
      expect(asUnread(withMerge, unread).missing.map(({ rule: kind, reason, known }) => [kind, reason, known])).toEqual([["merged", "unread", "not_merged"], ["approved", "not_approved", undefined]]);
    });
  });

  it("finds an empty list of criteria complete: there is nothing left to tick", () => {
    expect(reasons([rule("checklist")], { checklist: [] })).toEqual([]);
  });

  it("names the open pull request to ask about when only a commit of it meets the rules, until it has been asked", () => {
    const open = pr({ state: "open" });
    const merged = pr({ number: 8, url: `${REPO}/pull/8`, updatedAt: new Date(0) });
    const toAsk = (rules: IColumnRule[], over: RuledTask) => judgeRules(board(rules), "shipped", task(over)).toAsk;
    expect(toAsk([rule("ci")], { linkedPRs: [open] })).toBe(open.url);
    expect(toAsk([rule("ci")], { linkedPRs: [open], asked: [open.url] })).toBeUndefined();
    expect(toAsk([rule("ci")], { linkedPRs: [open, merged] })).toBeUndefined();
    expect(toAsk(ALL, {})).toBeUndefined();
    expect(toAsk([rule("checklist")], { linkedPRs: [open] })).toBeUndefined();
    expect(toAsk([rule("ci"), rule("checklist")], { linkedPRs: [open], checklist: [{ done: false }] })).toBeUndefined();
  });

  it("knows nothing of CI while a newer run may have replaced what is stored, by this move or an earlier read (BP-1318)", () => {
    for (const state of ["open", "merged"] as const) {
      for (const was of [pr({ state }), pr({ state, ci: "failure", ciPassed: false })]) {
        const asked = [was.url];
        expect(reasons([rule("ci")], { linkedPRs: [was], asked, doubted: new Set([was.url]) })).toEqual(["ci:unread"]);
        expect(reasons([rule("ci")], { linkedPRs: [{ ...was, ciDoubted: true }], asked })).toEqual(["ci:unread"]);
      }
      expect(reasons([rule("ci")], { linkedPRs: [pr({ state })], asked: [pr().url], doubted: new Set([`${REPO}/pull/8`]) })).toEqual([]);
    }
    expect(reasons([rule("merged")], { linkedPRs: [pr({ ciDoubted: true })] })).toEqual([]);
  });

  it("pins the write to a pass nobody has come to doubt meanwhile", () => {
    const link = pr();
    const { filter } = judgeRules(board([rule("ci")]), "shipped", task({ linkedPRs: [link] }));
    expect(sift(filter as never)(task({ linkedPRs: [link] }) as never)).toBe(true);
    expect(sift(filter as never)(task({ linkedPRs: [{ ...link, ciDoubted: true }] }) as never)).toBe(false);
  });

  it("pins the write to the one it was sure of, not to another that looks as good", () => {
    const open = pr({ state: "open" });
    const other = pr({ number: 8, url: `${REPO}/pull/8`, state: "open" });
    const { filter } = judgeRules(board([rule("ci")]), "shipped", task({ linkedPRs: [open, other], asked: [other.url] }));
    expect(sift(filter as never)(task({ linkedPRs: [open] }) as never)).toBe(false);
    expect(sift(filter as never)(task({ linkedPRs: [other] }) as never)).toBe(true);
  });

  it("pins the write to what it was judged on", () => {
    const { filter } = judgeRules(board(ALL), "shipped", task());
    const still = (over: RuledTask) => sift(filter as never)(task(over) as never);
    expect(still({})).toBe(true);
    expect(still({ linkedPRs: [pr({ ci: "failure", ciPassed: false })] })).toBe(false);
    expect(still({ linkedPRs: [pr({ ciNotReported: false })] })).toBe(true);
    expect(still({ linkedPRs: [pr({ ciNotReported: true })] })).toBe(false);
    expect(still({ linkedPRs: [pr({ state: "open" })] })).toBe(false);
    expect(still({ linkedPRs: [pr({ baseBranch: "playground" })] })).toBe(false);
    expect(still({ linkedPRs: [] })).toBe(false);
    expect(still({ checklist: [{ done: false }] })).toBe(false);
    expect(still({ category: "Docs" })).toBe(false);
  });

  it("pins the category of a task its rules do not cover, or a change of it would slip past them", () => {
    const { filter } = judgeRules(board([rule("merged", ["Bug"])]), "shipped", task({ category: "Docs" }));
    expect(filter).toEqual({ category: "Docs" });
  });
});

describe("judgeHold with a column's rules", () => {
  const stored = { ...task({ linkedPRs: [] }), status: "review", assignee: null, agent: null };
  const on = board([rule("merged")]);

  it("asks only when the task enters the column", () => {
    expect(judgeHold(stored, { status: "shipped" }, UNATTENDED, on).rules.missing).toHaveLength(1);
    expect(judgeHold({ ...stored, status: "shipped" }, { status: "shipped" }, UNATTENDED, on).rules).toMatchObject({ ruled: false, missing: [] });
    expect(judgeHold(stored, { assignee: "x" }, PERSON, on).rules.ruled).toBe(false);
  });

  it("judges what the same write leaves, and does not pin what it sets", () => {
    const ready = { ...stored, linkedPRs: [pr()], checklist: [{ done: false }] };
    const rules = board([rule("merged"), rule("checklist")]);
    const verdict = judgeHold(ready, { status: "shipped", checklist: [{ done: true }], category: "Feature" }, PERSON, rules);
    expect(verdict.rules.missing).toEqual([]);
    expect(verdict.filter).toHaveProperty("linkedPRs");
    expect(verdict.filter).not.toHaveProperty("checklist");
    expect(verdict.filter).not.toHaveProperty("category");
    expect(judgeHold(ready, { status: "shipped", category: "Feature" }, PERSON, rules).rules.missing).toHaveLength(1);
  });

  it("adds nothing to the write of a board without rules", () => {
    const before = judgeHold(stored, { status: "shipped" }, PERSON, { columns: COLUMNS });
    expect(before.rules).toEqual({ ruled: false, missing: [], filter: {} });
    expect(Object.keys(before.filter)).not.toEqual(expect.arrayContaining(["category"]));
  });
});

describe("what a refusal says", () => {
  it("names everything missing in one sentence, each thing once", () => {
    const { missing } = judgeRules(board(ALL), "shipped", task({ linkedPRs: [], checklist: [{ done: true }, {}] }));
    expect(missingText(missing)).toBe("no pull request is linked to it, and 1 of its 2 acceptance criteria is not ticked");
  });

  it("names the branch a pull request has to go into and the check that has not reported, for a screen to print", () => {
    const missing = (over: Parameters<typeof pr>[0]) => judgeRules(board([rule("merged"), rule("ci")]), "shipped", task({ linkedPRs: [pr(over)] })).missing;
    expect(missing({ baseBranch: "release" })).toMatchObject([{ reason: "other_branch", baseBranch: "main", pullRequest: 7 }, { reason: "other_branch", baseBranch: "main" }]);
    expect(missing({ ciPassed: false, ci: "running", ciNotReported: true, ciLabel: "gate" })).toMatchObject([{ reason: "ci_not_reported", check: "gate" }]);
  });

  it("says what could not be read again, and leaves the rest as it was", () => {
    const { missing } = judgeRules(board(ALL), "shipped", task({ linkedPRs: [pr({ state: "open" })], checklist: [{}] }));
    const said = asUnread(missing, { why: "GitHub did not answer", short: "No answer", rules: ["merged", "ci"] });
    expect(said.missing.map(({ reason, known }) => [reason, known])).toEqual([["unread", "not_merged"], ["unticked", undefined]]);
    expect(said.short).toBe("No answer");
    expect(missingText(said.missing, said.why)).toBe(
      "its pull request #7 is not merged into main yet, and its one acceptance criterion is not ticked. This is what the board knew before, and it could not be read again now: GitHub did not answer"
    );
  });

  it("says why once, however many rules it is about, and not at all when they are not among what is missing", () => {
    const { missing } = judgeRules(board(ALL), "shipped", task({ linkedPRs: [pr({ state: "open", ci: "running", ciPassed: false })] }));
    const { why } = asUnread(missing, { why: "GitHub did not answer", short: "No answer", rules: ["merged", "ci"] });
    expect(missingText(missing, why).match(/GitHub did not answer/g)).toHaveLength(1);
    expect(asUnread(missing.slice(0, 1), { why: "GitHub did not say", short: "No answer", rules: ["ci"] })).toEqual({ missing: missing.slice(0, 1) });
  });

  it.each([
    ["one repository", {}, "https://github.com/acme/renamed/pull/7", "its pull request is in acme/renamed, and this board's repository is acme/app (Settings, Integrations): if it was renamed, update it there"],
    ["GitLab", { repositoryUrl: "https://gitlab.com/acme/tools/app" }, "https://gitlab.com/acme/tools/renamed/-/merge_requests/7", "its pull request is in acme/tools/renamed, and this board's repository is acme/tools/app (Settings, Integrations): if it was renamed, update it there, then sync the board"],
    ["another host", {}, "https://git.example.com/acme/app/pull/7", "its pull request is in git.example.com/acme/app, and this board's repository is github.com/acme/app (Settings, Integrations): if it was renamed, update it there"],
    ["an address with a token in it", { repositoryUrl: "https://maya:secret@github.com/acme/app" }, "https://github.com/acme/renamed/pull/7", "its pull request is in acme/renamed, and this board's repository is acme/app (Settings, Integrations): if it was renamed, update it there"],
    ["several", { repositories: ["app", "docs", "site", "api"].map((name) => ({ _id: name, url: `https://github.com/acme/${name}` })) }, "https://github.com/acme/renamed/pull/7", "its pull request is in acme/renamed, and this board's repositories are acme/app, acme/docs, acme/site and 1 more (Settings, Integrations): if it was renamed, update it there"],
    ["none", { repositoryUrl: "" }, "https://github.com/acme/renamed/pull/7", "its pull request is in acme/renamed, and this board names no repository (Settings, Integrations)"],
  ])("names both repositories and the setting for a pull request of another one: %s", (_which, more, url, said) => {
    const { missing } = judgeRules(board([rule("merged")], more as Partial<RuleBoard>), "shipped", task({ linkedPRs: [pr({ url, provider: url.includes("gitlab") ? "gitlab" : "github" })] }));
    expect(missingText(missing)).toBe(said);
  });

  it.each([
    ["no scheme", "maya:hunter2@github.com/acme/app", "github.com/acme/app"],
    ["a slash in the password", "https://maya:hun/ter2@github.com/acme/app", "acme/app"],
    ["a token in the query", "https://github.com/acme/app.git?private_token=hunter2", "acme/app"],
    ["a part after #", "https://github.com/acme/app#hunter2", "acme/app"],
    ["an @ in the query", "https://github.com/acme/app?private_token=hun@ter2", "an address that cannot be shown"],
    ["a # in the password", "https://maya:hun#ter2@github.com/acme/app", "an address that cannot be shown"],
    ["an ssh address", "git@github.com:acme/app.git", "acme/app"],
  ])("keeps what is secret in an address out of the sentence, the board's or the link's: %s", (_which, address, shown) => {
    const text = (url: string, repositoryUrl: string) => missingText(judgeRules(board([rule("merged")], { repositoryUrl }), "shipped", task({ linkedPRs: [pr({ url })] })).missing);
    const ofBoard = text("https://github.com/acme/renamed/pull/7", address);
    expect(ofBoard).toContain(`this board's repository is ${shown} (`);
    const ofLink = text(`${address}/pull/7`, "https://github.com/acme/other");
    for (const said of [ofBoard, ofLink]) expect(said).not.toMatch(/maya|hun|ter2|token/);
  });

  it("names the setting that says which branch a pull request must go into, and where it is", () => {
    const { missing } = judgeRules(board([rule("merged")]), "shipped", task({ linkedPRs: [pr({ baseBranch: "develop" })] }));
    expect(missingText(missing)).toBe("its pull request #7 goes into develop, not main (the base branch in Settings, Workers)");
  });

  it("carries a reason code of its own beside the sentence", () => {
    const ruleConflict = { column: { id: "shipped", label: "Shipped" }, missing: [] };
    expect(refusalBody({ error: "no", ruleConflict })).toEqual({ error: "no", reason: "column_rules", ruleConflict });
    expect(refusalBody({ error: "no" })).toEqual({ error: "no" });
  });
});

describe("parseColumnRules", () => {
  const project = { ...board([]), categories: [{ name: "Bug" }, { name: "Feature" }], githubToken: "t" };
  const refusal = (input: unknown, over = {}) => (parseColumnRules(input, { ...project, ...over }) as { error?: string }).error ?? "";

  it("takes the whole list, each category once", () => {
    expect(parseColumnRules([rule("merged", ["Bug", "Bug"])], project)).toEqual({ rules: [rule("merged", ["Bug"])] });
    expect(parseColumnRules([], project)).toEqual({ rules: [] });
  });

  it.each([
    ["a list", {}, /must be an array/],
    ["an entry that is not an object", ["x"], /must be objects/],
    ["a column the board lacks", [rule("merged", ["Bug"], "nope")], /does not have: "nope"/],
    ["a column that is not done", [rule("merged", ["Bug"], "review")], /not a done column/],
    ["a rule nobody can judge", [{ column: "shipped", rule: "signed", categories: ["Bug"] }], /one of: merged, ci, approved, checklist/],
    ["no category", [rule("merged", [])], /at least one category/],
    ["a category the board lacks", [rule("merged", ["Nope"])], /does not have: "Nope"/],
    ["one rule twice", [rule("merged", ["Bug"]), rule("merged", ["Feature"])], /twice/],
  ])("refuses %s", (_name, input, said) => {
    expect(refusal(input)).toMatch(said);
  });

  it("refuses a rule the board has no way to judge", () => {
    expect(refusal([rule("merged")], { repositoryUrl: "" })).toMatch(/needs a repository/);
    expect(refusal([rule("ci")], { githubToken: "" })).toMatch(/GitHub token/);
    const gitlab = { repositoryUrl: "https://gitlab.com/acme/app", githubToken: "", gitlabToken: "t" };
    expect(refusal([rule("ci")], gitlab)).toMatch(/GitLab merge request is not read/);
    expect(refusal([rule("merged")], gitlab)).toBe("");
    expect(refusal([rule("merged")], { ...gitlab, gitlabToken: "" })).toMatch(/GitLab token/);
    expect(refusal([rule("checklist")], { repositoryUrl: "", githubToken: "" })).toBe("");
  });

  it("keeps a rule the board has already, though its token is gone", () => {
    expect(refusal([rule("merged", ["Bug"])], { columnRules: [rule("merged")], githubToken: "" })).toBe("");
  });
});

describe("ruleObstacle", () => {
  const GITLAB = { repositoryUrl: "https://gitlab.com/acme/app" };
  it.each([
    ["merged", { repositoryUrl: REPO, githubToken: "x" }, null],
    ["merged", { repositoryUrl: REPO }, "github_token"],
    ["ci", { ...GITLAB, gitlabToken: "x" }, "github"],
    ["approved", { ...GITLAB, gitlabToken: "x" }, null],
    ["merged", GITLAB, "gitlab_token"],
    ["merged", { repositoryUrl: "" }, "repository"],
    ["merged", { repositoryUrl: "https://git.example.com/acme/app" }, "known_host"],
    ["checklist", { repositoryUrl: "" }, null],
  ] as const)("%s on %j: %s", (kind, board, obstacle) => {
    expect(ruleObstacle(board, kind)).toBe(obstacle);
  });

  it("knows the instance's own GitHub where a browser names it", () => {
    const board = { repositoryUrl: "https://github.acme.example/acme/app", githubToken: "x" };
    expect(ruleObstacle(board, "ci", "https://github.acme.example")).toBeNull();
    expect(ruleObstacle(board, "merged", "https://github.com")).toBe("known_host");
  });
});

describe("sameRules", () => {
  it("looks at what is asked for and not at the order", () => {
    expect(sameRules([rule("ci"), rule("merged", ["Feature", "Bug"])], [rule("merged"), rule("ci")])).toBe(true);
    expect(sameRules([], undefined)).toBe(true);
    for (const other of [[rule("merged")], [rule("merged"), rule("ci", ["Bug"])], [rule("merged"), rule("ci", ["Bug", "Feature"], "dropped")], [rule("merged"), rule("checklist")]]) {
      expect(sameRules([rule("merged"), rule("ci")], other)).toBe(false);
    }
  });

  it("does not fall over what is no list of rules", () => {
    for (const sent of [null, "x", [null], [1], [{ categories: 3 }]]) expect(sameRules(sent, [rule("merged")])).toBe(false);
  });
});

describe("weakensRules", () => {
  it.each([
    ["the same rules", ALL, false],
    ["one more", [...ALL, rule("checklist", ["Bug"], "dropped")], false],
    ["a rule taken off", [rule("merged"), rule("ci")], true],
    ["a category taken out", [rule("merged", ["Bug"]), rule("ci"), rule("checklist")], true],
    ["a rule put on another column", [rule("merged", undefined, "dropped"), rule("ci"), rule("checklist")], true],
  ])("%s", (_name, after, weaker) => {
    expect(weakensRules(ALL, after)).toBe(weaker);
  });

  it("is never so where there were none", () => {
    expect(weakensRules(undefined, [])).toBe(false);
  });
});

it("describes what changed in the rules, before and after, and nothing that did not", () => {
  const after = [rule("merged", ["Bug"]), rule("ci"), rule("checklist", ["Bug"], "dropped")];
  expect(describeRuleChanges(board([]), ALL, after)).toEqual([
    "Shipped · Pull Request Merged: Bug, Feature → Bug",
    "Shipped · Acceptance Criteria Ticked: Bug, Feature → none",
    "Dropped · Acceptance Criteria Ticked: none → Bug",
  ]);
});
