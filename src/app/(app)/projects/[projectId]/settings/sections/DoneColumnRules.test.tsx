// @vitest-environment happy-dom
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SettingsProvider, useDirtyRegistry } from "@/components/settings/settings-context";
import { PERMISSIONS } from "@/lib/permissions";
import type { ApiProject, ColumnRulesPreview, IColumnRule } from "@/types";
import { DoneColumnRules } from "./DoneColumnRules";

const { api, toast } = vi.hoisted(() => ({ api: { post: vi.fn(), put: vi.fn() }, toast: vi.fn() }));
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

const PROJECT = {
  _id: "p1",
  key: "TP",
  permissions: [...PERMISSIONS],
  repositoryUrl: "https://github.com/acme/app",
  githubTokenSet: true,
  githubWebBase: "https://github.com",
  columns: [
    { id: "review", label: "Review", role: "review", order: 0 },
    { id: "done", label: "Done", role: "done", order: 1 },
    { id: "dropped", label: "Dropped", role: "done", order: 2 },
  ],
  categories: [{ _id: "1", name: "bug", color: "#111111" }, { _id: "2", name: "feature", color: "#222222" }, { _id: "3", name: "docs", color: "#333333" }],
  worker: { policy: { baseBranch: "main" }, policyOverrides: [] },
} as unknown as ApiProject;
const MERGED: IColumnRule = { column: "done", rule: "merged", categories: ["bug"] };
const CODE = ["bug", "feature"];

function Harness({ initial, next }: { initial: ApiProject; next?: Partial<ApiProject> }) {
  const [project, setProject] = useState(initial);
  const { register, unregister, pending, total } = useDirtyRegistry();
  return (
    <SettingsProvider register={register} unregister={unregister}>
      <output>{total}</output>
      <button onClick={() => pending.forEach((group) => group.save())}>Save all</button>
      <button onClick={() => pending.forEach((group) => group.discard())}>Discard all</button>
      <button onClick={() => setProject({ ...project, ...next })}>Changed elsewhere</button>
      <DoneColumnRules projectId="p1" project={project} replaceProject={setProject} />
    </SettingsProvider>
  );
}

const show = (over: Partial<ApiProject> = {}, next?: Partial<ApiProject>) => render(<Harness initial={{ ...PROJECT, ...over }} next={next} />);
const column = (label: string) => within(screen.getByRole("group", { name: `Rules of ${label}` }));
const rule = (name: string, label = "Done") => screen.getByRole("switch", { name: `${name} for ${label}` }) as HTMLInputElement;
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const dirty = () => screen.getByRole("status").textContent;
const sent = () => api.put.mock.calls.at(-1)?.[1];

beforeEach(() => {
  api.post.mockReset().mockResolvedValue({ inReview: 0, columns: [] });
  api.put.mockReset().mockImplementation(async (_path: string, body: object) => ({ ...PROJECT, ...body, worker: PROJECT.worker }));
  toast.mockReset();
});
afterEach(cleanup);

describe("the rules of the done columns", () => {
  it("says which done column has none, and offers sets to start from only there", () => {
    show({ columnRules: [MERGED] });
    expect(column("Done").queryByText("No Rules")).toBeNull();
    expect(column("Done").queryByRole("button", { name: "Merged, CI Green" })).toBeNull();
    expect(column("Dropped").getByText("No Rules")).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Rules of Review" })).toBeNull();
  });

  it("fills a column from a set, for the categories that come with code, and saves it with what it was", async () => {
    show();
    fireEvent.click(column("Done").getByRole("button", { name: "Merged, CI Green, Approved" }));
    expect(dirty()).toBe("1");
    expect(document.activeElement).toBe(rule("Pull Request Merged"));
    press("Save all");
    await waitFor(() => expect(dirty()).toBe("0"));
    expect(sent()).toEqual({
      columnRules: ["merged", "ci", "approved"].map((kind) => ({ column: "done", rule: kind, categories: CODE })),
      columnRulesBefore: [],
    });
    expect(rule("Approved by a Person").checked).toBe(true);
    expect(rule("Acceptance Criteria Ticked").checked).toBe(false);
  });

  it("switches Merged on with CI, and says what CI alone lets through", () => {
    show();
    fireEvent.click(rule("CI Green"));
    expect(rule("Pull Request Merged").checked).toBe(true);
    expect(screen.queryByText("An open pull request passes too.")).toBeNull();
    fireEvent.click(rule("Pull Request Merged"));
    expect(screen.getByText("An open pull request passes too.")).toBeTruthy();
  });

  it.each(["ci", "approved"] as const)("says that %s lets an open pull request in for a category that is not under Merged, and only then", (kind) => {
    const said = (rules: IColumnRule[]) => {
      cleanup();
      show({ columnRules: rules });
      return column("Done").queryAllByText("An open pull request passes too.").length;
    };
    const wide = { column: "done", rule: kind, categories: CODE };
    expect(said([wide])).toBe(1);
    expect(said([MERGED, wide])).toBe(1);
    expect(said([{ ...MERGED, categories: CODE }, wide])).toBe(0);
    expect(said([{ ...MERGED, column: "dropped", categories: CODE }, wide])).toBe(1);
    expect(said([{ ...MERGED, rule: "checklist" }])).toBe(0);
  });

  it("switches nothing on with Approved", () => {
    show();
    fireEvent.click(rule("Approved by a Person"));
    expect(screen.getAllByRole("switch", { checked: true })).toEqual([rule("Approved by a Person")]);
  });

  it("does not hold on to an edit that was taken back: a rename since is neither undone nor refused", async () => {
    const renamed = { ...MERGED, categories: ["defect"] };
    show({ columnRules: [MERGED] }, { columnRules: [renamed], categories: [{ _id: "1", name: "defect", color: "#111111" }] as never });
    fireEvent.click(rule("Acceptance Criteria Ticked"));
    fireEvent.click(rule("Acceptance Criteria Ticked"));
    press("Changed elsewhere");
    expect(dirty()).toBe("0");
    fireEvent.click(rule("Acceptance Criteria Ticked"));
    press("Save all");
    await waitFor(() => expect(sent()).toEqual({ columnRules: [renamed, { ...renamed, rule: "checklist" }], columnRulesBefore: [renamed] }));
  });

  it("drops an edit that somebody else has saved meanwhile", () => {
    const both = [MERGED, { ...MERGED, rule: "checklist" as const }];
    show({ columnRules: [MERGED] }, { columnRules: both });
    fireEvent.click(rule("Acceptance Criteria Ticked"));
    expect(dirty()).toBe("1");
    press("Changed elsewhere");
    expect(dirty()).toBe("0");
  });

  it("is not an edit once a rule is off and on again", () => {
    show({ columnRules: [{ ...MERGED, categories: ["feature", "bug"] }, { column: "done", rule: "checklist", categories: CODE }] });
    fireEvent.click(rule("Pull Request Merged"));
    expect(dirty()).toBe("1");
    fireEvent.click(rule("Pull Request Merged"));
    expect(dirty()).toBe("0");
  });

  it("does not offer CI on a GitLab board, and says why", () => {
    show({ repositoryUrl: "https://gitlab.com/acme/app", gitlabTokenSet: true, githubTokenSet: false });
    expect(rule("CI Green").disabled).toBe(true);
    expect(column("Done").getByText("Needs a GitHub repository.")).toBeTruthy();
    expect(column("Done").getAllByRole("button").map((one) => one.textContent)).toEqual(["Merged", "Merged, Approved", "Criteria Ticked"]);
    fireEvent.click(column("Done").getByRole("button", { name: "Merged" }));
    expect([rule("Pull Request Merged").checked, rule("CI Green").checked]).toEqual([true, false]);
  });

  it("offers only the criteria where the board has no repository, and lets a saved rule be taken off and put back", () => {
    show({ repositoryUrl: "", columnRules: [MERGED] });
    expect(column("Dropped").getAllByRole("button").map((one) => one.textContent)).toEqual(["Criteria Ticked"]);
    fireEvent.click(column("Dropped").getByRole("button", { name: "Criteria Ticked" }));
    expect(document.activeElement).toBe(rule("Acceptance Criteria Ticked", "Dropped"));
    fireEvent.click(rule("Pull Request Merged"));
    expect(rule("Pull Request Merged").disabled).toBe(false);
    expect(rule("Pull Request Merged", "Dropped").disabled).toBe(true);
  });

  it("does not save a rule for no category", async () => {
    show({ columnRules: [MERGED] });
    fireEvent.click(screen.getByRole("combobox", { name: /Categories for Pull Request Merged of Done/ }));
    fireEvent.click(await screen.findByRole("option", { name: "bug" }));
    press("Save all");
    expect(toast).toHaveBeenCalledWith("Choose a category for each rule.", "error");
    expect(api.put).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
  });

  it("keeps the edit when the save is refused, and sends what the edit began from, not what arrived since", async () => {
    show({ columnRules: [MERGED] }, { columnRules: [] });
    fireEvent.click(rule("Acceptance Criteria Ticked"));
    press("Changed elsewhere");
    fireEvent.click(rule("Acceptance Criteria Ticked", "Dropped"));
    api.put.mockRejectedValueOnce(new Error("The column rules have changed meanwhile."));
    press("Save all");
    await waitFor(() => expect(toast).toHaveBeenCalledWith("The column rules have changed meanwhile.", "error"));
    expect(sent().columnRulesBefore).toEqual([MERGED]);
    expect(rule("Acceptance Criteria Ticked").checked).toBe(true);
    press("Discard all");
    expect(rule("Pull Request Merged").checked).toBe(false);
  });

  it("says that issues from Jira are not checked only on a board that has them", () => {
    show({ columnRules: [MERGED] });
    expect(screen.queryByText(/Jira/)).toBeNull();
    cleanup();
    show({ columnRules: [MERGED], jiraHost: "https://acme.atlassian.net", jiraProjectKey: "AC", jiraTokenSet: true });
    expect(screen.getByText("Issues Jira brings in as done are not checked.")).toBeTruthy();
  });
});

describe("the base branch", () => {
  it("is asked for only beside a rule about pull requests, and saved alone when only it changed", async () => {
    show({ columnRules: [{ ...MERGED, rule: "checklist" }] });
    expect(screen.queryByText("Base Branch")).toBeNull();
    cleanup();

    show({ columnRules: [MERGED] });
    fireEvent.change(screen.getByLabelText("Base Branch"), { target: { value: "develop " } });
    press("Save all");
    await waitFor(() => expect(sent()).toEqual({ worker: { policy: { baseBranch: "develop" } } }));
  });

  it("stays in sight while it is changed or typed in, though no rule asks for it any more", async () => {
    show({ columnRules: [MERGED] });
    const field = screen.getByLabelText<HTMLInputElement>("Base Branch");
    const type = (value: string) => fireEvent.change(field, { target: { value } });
    type("--x");
    fireEvent.click(rule("Pull Request Merged"));
    expect(screen.getByText("Not a branch name.")).toBeTruthy();
    fireEvent.focus(field);
    for (const value of ["main", "main-2", "main"]) type(value);
    expect(screen.getByLabelText("Base Branch")).toBe(field);
    fireEvent.blur(field);
    expect(screen.queryByLabelText("Base Branch")).toBeNull();
    press("Save all");
    await waitFor(() => expect(sent()).toEqual({ columnRules: [], columnRulesBefore: [MERGED] }));
  });

  it("follows a change made in Workers after what was typed here was taken back", () => {
    show({ columnRules: [MERGED] }, { worker: { policy: { baseBranch: "trunk" } } as never });
    const field = screen.getByLabelText("Base Branch") as HTMLInputElement;
    fireEvent.change(field, { target: { value: "develop" } });
    fireEvent.change(field, { target: { value: "main" } });
    press("Changed elsewhere");
    expect([field.value, dirty()]).toEqual(["trunk", "0"]);
  });

  it("refuses what is no branch name, and is text for whoever may not manage workers", () => {
    show({ columnRules: [MERGED] });
    fireEvent.change(screen.getByLabelText("Base Branch"), { target: { value: "--x" } });
    press("Save all");
    expect(api.put).not.toHaveBeenCalled();
    cleanup();

    show({ columnRules: [MERGED], permissions: ["column.manage"] as never });
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText("main")).toBeTruthy();
  });
});

describe("the preview", () => {
  const ANSWER: ColumnRulesPreview = {
    inReview: 12,
    columns: [{ column: "done", stopped: 5, reasons: [{ reason: "no_pull_request", count: 4, tasks: ["TP-9", "TP-8", "TP-7"] }, { reason: "other_branch", count: 1, tasks: ["TP-3"] }] }],
  };

  it("is asked for an edit only, and says how many tasks in review would be stopped, by what and which", async () => {
    api.post.mockResolvedValue(ANSWER);
    show({ columnRules: [MERGED] });
    fireEvent.click(rule("Acceptance Criteria Ticked"));
    expect(await column("Done").findByText("5 of 12 tasks in review would be stopped")).toBeTruthy();
    expect(column("Done").getAllByRole("listitem").map((one) => one.textContent)).toEqual(["No pull request: TP-9, TP-8, TP-7 and 1 more", "Pull request into another branch: TP-3"]);
    expect(api.post.mock.calls).toEqual([["/api/projects/p1/column-rules/preview", { columnRules: [MERGED, { ...MERGED, rule: "checklist" }], baseBranch: "main" }]]);

    press("Discard all");
    expect(screen.queryByText(/in review/)).toBeNull();
  });

  it.each([
    [{ inReview: 3, columns: [{ column: "done", stopped: 0, reasons: [] }] }, "All 3 tasks in review pass."],
    [{ inReview: 0, columns: [{ column: "done", stopped: 0, reasons: [] }] }, "No tasks in review to check."],
    [null, "The tasks in review could not be checked."],
  ])("says %j as: %s", async (answer, text) => {
    if (answer) api.post.mockResolvedValue(answer);
    else api.post.mockRejectedValue(new Error("down"));
    show();
    fireEvent.click(column("Done").getByRole("button", { name: "Criteria Ticked" }));
    expect(await column("Done").findByText(text)).toBeTruthy();
    expect(column("Dropped").queryByText(text)).toBeNull();
  });
});
