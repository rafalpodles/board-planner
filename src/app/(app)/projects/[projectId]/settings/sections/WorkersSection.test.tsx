// @vitest-environment happy-dom
import { PERMISSIONS, WORK_PERMISSIONS } from "@/lib/permissions";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, fireEvent, within } from "@testing-library/react";
import { WorkersSection } from "./WorkersSection";
import { SettingsProvider } from "@/components/settings/settings-context";
import { ApiProject } from "@/types";

const { api, toast, store } = vi.hoisted(() => ({
  api: { get: vi.fn(), put: vi.fn() },
  toast: vi.fn(),
  store: {
    allAgents: [] as Record<string, unknown>[],
    loading: false,
    failed: false,
    retry: vi.fn(),
  },
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/app/(app)/agents/store", () => ({ useStore: () => store }));

const PROJECT_OID = "68b1000000000000000000a1";

function project(over: Partial<ApiProject> = {}): ApiProject {
  return {
    _id: PROJECT_OID,
    key: "TP",
    name: "Test Project",
    description: "",
    icon: "",
    canAdmin: true, permissions: [...PERMISSIONS],
    repositoryUrl: "git@github.com:owner/board-planner.git",
    worker: {
      enabled: false,
      agent: null,
      policy: {
        autoMerge: false,
        reviewGate: true,
        baseBranch: "main",
        taskTimeoutMs: 1_800_000,
        runCeilingMs: 5_400_000,
        maxDiffLines: 400,
        maxDiffFiles: 10,
        model: "opus",
        fallbackModel: "sonnet",
        reviewModel: "opus",
        installCommand: "",
        buildCommand: "",
        testCommand: "",
        workingDirectory: "",
      },
      policyOverrides: [],
    },
    ...over,
  } as ApiProject;
}

function renderSection(isAdmin: boolean, over: Partial<ApiProject> = {}) {
  return render(
    <SettingsProvider register={vi.fn()} unregister={vi.fn()}>
      <WorkersSection
        projectId="TP"
        project={project(over)}
        patchProject={vi.fn()}
        replaceProject={vi.fn()}
        isAdmin={isAdmin}
        stats={null}
      />
    </SettingsProvider>
  );
}

beforeEach(() => {
  api.get.mockReset();
  api.put.mockReset();
  toast.mockReset();
  api.get.mockResolvedValue([]);
  api.put.mockResolvedValue({ ok: true });
  store.allAgents = [];
  store.loading = false;
  store.failed = false;
  store.retry.mockReset();
});
afterEach(cleanup);

// Both settings described a routing model BP-358 replaced: one nominated user per project, and a
// switch widening the claim to unassigned work. A task now goes to the machine of the person it
// was assigned to, so neither has anything left to say.
describe("WorkersSection", () => {
  it("shows what a gate runs by default", async () => {
    renderSection(true);
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());

    const test = screen.getByLabelText("Test Command") as HTMLInputElement;
    expect(test.value).toBe("");
    expect(test.placeholder).toBe("npm test");
    expect((screen.getByLabelText("Working Directory") as HTMLInputElement).placeholder).toBe("the repository's root");
    expect(screen.getByTestId("gate-commands-hint").textContent).toContain("cannot read the home folder");
  });

  it("stops promising npm for the blank commands once one is set, since none of them runs it then", async () => {
    renderSection(true);
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());

    fireEvent.change(screen.getByLabelText("Test Command"), { target: { value: "go test ./..." } });

    expect((screen.getByLabelText("Build Command") as HTMLInputElement).placeholder).toBe("needed by the Builds gate");
    expect((screen.getByLabelText("Install Command") as HTMLInputElement).placeholder).toBe("needed by the Builds gate");
    expect((screen.getByLabelText("Working Directory") as HTMLInputElement).placeholder).toBe("the repository's root");

    fireEvent.change(screen.getByLabelText("Install Command"), { target: { value: "go mod download" } });
    expect((screen.getByLabelText("Build Command") as HTMLInputElement).placeholder).toBe("none");
  });

  it("says what is wrong on the row, tied to the field", async () => {
    renderSection(true);
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());

    const test = screen.getByLabelText("Test Command") as HTMLInputElement;
    fireEvent.change(test, { target: { value: "make && curl evil.example" } });

    expect(test.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByText(/^Test Command must be a program name/)).toBeTruthy();
    expect(test.getAttribute("aria-describedby")).toContain(screen.getByTestId("gate-commands-hint").id);
  });

  it("takes over a base branch saved in Board, and keeps one being typed here", async () => {
    const section = (branch: string) => {
      const { worker } = project();
      return (
        <SettingsProvider register={vi.fn()} unregister={vi.fn()}>
          <WorkersSection
            projectId="TP"
            project={project({ worker: { ...worker!, policy: { ...worker!.policy, baseBranch: branch }, policyOverrides: ["baseBranch"] } as never })}
            patchProject={vi.fn()} replaceProject={vi.fn()} isAdmin stats={null}
          />
        </SettingsProvider>
      );
    };
    const { rerender } = render(section("main"));
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());
    const branch = screen.getByLabelText("Base Branch") as HTMLInputElement;

    rerender(section("develop"));
    expect(branch.value).toBe("develop");

    fireEvent.change(branch, { target: { value: "release" } });
    rerender(section("trunk"));
    expect(branch.value).toBe("release");
  });

  it("offers neither a nominee nor a claim scope", async () => {
    renderSection(true);
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());

    expect(screen.queryByText(/hand tasks over to/i)).toBeNull();
    expect(screen.queryByText(/tasks a worker may take/i)).toBeNull();
  });

  it("still offers the switch that enables workers at all", async () => {
    renderSection(true);
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());

    expect(screen.getByText(/let workers run tasks for this project/i)).not.toBeNull();
  });

  // The hint used to describe a scope; it now has to describe routing on its own, or it promises a
  // choice the settings screen no longer offers
  it("describes the new routing on the enable switch's hint", async () => {
    renderSection(true);
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());

    expect(
      screen.getByText(
        "A task goes to the machine of the person it is assigned to, once it names an agent."
      )
    ).not.toBeNull();
  });
});

// BP-703. Inside a sentence of muted text, primary blue alone is 1.13:1 against its neighbours
describe("the link to the steps and gates", () => {
  it("is underlined at rest, not only on hover", async () => {
    renderSection(true);
    await waitFor(() => expect(screen.queryByText("Loading…")).toBeNull());

    const link = screen.getByRole("link", { name: "steps and gates" });
    expect(link.className.split(/\s+/)).toContain("underline");
  });
});

// BP-777. The list said "live" for a machine whose worker refused its checkout of this board.
describe("machines offering this repository", () => {
  function worker(over: Record<string, unknown> = {}) {
    return {
      _id: "w1",
      name: "ada-mbp",
      host: "ada.local",
      repos: [{ remote: "git@github.com:owner/board-planner.git", path: "/Users/ada/board-planner" }],
      stale: false,
      bindingError: "",
      ...over,
    };
  }

  async function listed(workers: Record<string, unknown>[]) {
    api.get.mockImplementation(async (url: string) => (url === "/api/admin/workers" ? workers : []));
    renderSection(true);
    await waitFor(() => expect(screen.getAllByTestId("offering-machine")).toHaveLength(workers.length));
  }

  it("names a machine whose checkout of this board is refused, and says what to do", async () => {
    await listed([
      worker({
        bindingError: `68b1000000000000000000ff: refused elsewhere; ${PROJECT_OID}: /private/tmp/bp is under the sensitive directory /private/tmp`,
      }),
    ]);

    expect(screen.getByTestId("offering-machine-state").textContent).toBe("cannot use its checkout");
    expect(screen.getByTestId("offering-machine-error").textContent).toBe(
      "Its checkout is in /private/tmp, a directory the worker refuses to work in. Move the checkout somewhere else, such as your home folder, and update repos.json on that machine."
    );
  });

  it("still calls a machine live when only another board's checkout is refused", async () => {
    await listed([worker({ bindingError: "68b1000000000000000000ff: refused elsewhere" })]);

    expect(screen.getByTestId("offering-machine-state").textContent).toBe("live");
    expect(screen.queryByTestId("offering-machine-error")).toBeNull();
  });

  // BP-762. Switched off, it is refused its heartbeat, and read here as not reporting
  it("says a machine an admin switched off is switched off, not that it has gone quiet", async () => {
    await listed([worker({ stale: true, condition: { state: "disabled", haltedBy: null } })]);

    expect(screen.getByTestId("offering-machine-state").textContent).toBe("switched off");
  });

  // The server's reading, the one the task rail and Settings → Machines use: a machine's own report
  // while it is fresh, and an older worker's acknowledged command otherwise
  it.each([
    ["paused", "machine"],
    ["stopped", "board"],
  ] as const)("says a machine the server reads as %s is %s, whoever halted it", async (state, haltedBy) => {
    await listed([worker({ condition: { state, haltedBy } })]);

    expect(screen.getByTestId("offering-machine-state").textContent).toBe(state);
  });

  it("says a machine whose sandbox check failed is failing it, not live", async () => {
    await listed([worker({ condition: { state: "failing", haltedBy: null } })]);

    const state = screen.getByTestId("offering-machine-state");
    expect(state.textContent).toBe("not taking work: a check is failing");
    expect(state.className).toContain("text-danger");
  });

  it("colours a halted machine as halted even when it also refuses its checkout", async () => {
    await listed([
      worker({
        condition: { state: "paused", haltedBy: "machine" },
        bindingError: `${PROJECT_OID}: /private/tmp/bp is under the sensitive directory /private/tmp`,
      }),
    ]);

    const state = screen.getByTestId("offering-machine-state");
    expect(state.textContent).toBe("paused");
    expect(state.className).toContain("text-warning");
  });
});

function run(over: Record<string, unknown> = {}) {
  return {
    _id: "r1",
    taskKey: "TP-7",
    agentName: "Default",
    outcome: "failed",
    refusedBy: "",
    detail: "the build failed: 2 tests red",
    minutes: 4,
    costUsd: 0.42,
    finishedAt: new Date().toISOString(),
    ...over,
  };
}

function answerWithRuns(...runs: Record<string, unknown>[]) {
  api.get.mockImplementation((url: string) =>
    Promise.resolve(url.includes("/runs") ? runs : [])
  );
}

// BP-432: the detail was written by the worker on every exit and read by nobody. It was already in
// this response — only the rendering was missing.
describe("what a finished run said on the way out", () => {
  it("renders the detail on the run's row", async () => {
    answerWithRuns(run());

    renderSection(true);

    expect((await screen.findByTestId("run-detail")).textContent).toBe(
      "the build failed: 2 tests red"
    );
  });

  it("says how often a run repaired its change, and nothing of it for a run that did not", async () => {
    answerWithRuns(run({ costComplete: true, repairs: 1, repairCostUsd: 0.1 }), run({ _id: "r2", repairs: 0 }), run({ _id: "r3" }));

    renderSection(true);

    expect((await screen.findAllByTestId("run-repairs")).map((each) => each.textContent)).toEqual(["1 repair, $0.10 of the cost"]);
  });

  it("explains the plus after a cost that is only part of it, and only then", async () => {
    answerWithRuns(run({ costComplete: false }));
    renderSection(true);
    expect(await screen.findByText("$0.42+")).toBeTruthy();
    expect(screen.getByText(/A plus after a cost/)).toBeTruthy();

    cleanup();
    answerWithRuns(run({ costComplete: true }));
    renderSection(true);
    expect(await screen.findByText("$0.42")).toBeTruthy();
    expect(screen.queryByText(/A plus after a cost/)).toBeNull();
  });

  // The control: a refusal files the gate's key and leaves the detail empty, so a blank here is the
  // record being what it is rather than the rendering failing
  it("names the gate on a refusal, which records no detail", async () => {
    answerWithRuns(run({ outcome: "refused", refusedBy: "diff-size", detail: "" }));

    renderSection(true);

    expect(await screen.findByText("Refused: diff-size")).not.toBeNull();
    expect(screen.queryByTestId("run-detail")).toBeNull();
  });

  it("says that a machine was too old for the agent's skills", async () => {
    answerWithRuns(run({ skillsUnsupported: true }));
    renderSection(true);
    expect(await screen.findByText("Without the agent's skills: this machine is too old for them.")).toBeTruthy();
  });
});


/**
 * BP-458. Four things wrong with one control: it offered agents from boards this project is not,
 * swallowed the server's refusal in a bare `catch`, showed an empty box when no default was set,
 * and could not be cleared once one was.
 */
describe("the project's default agent", () => {
  // The settings route's param is the project KEY while ApiAgent.projectId is the ObjectId, so
  // these must differ — with both "p1" the implementation could compare the wrong one and pass.
  const OURS = { _id: "a1", name: "Ours", scope: "project", projectId: PROJECT_OID, projectName: "Test Project", description: "" };
  const THEIRS = { _id: "a2", name: "Theirs", scope: "project", projectId: "68b0000000000000000000zz".slice(0, 24), projectName: "Other Board", description: "" };
  const GLOBAL = { _id: "a3", name: "Default", scope: "global", projectId: null, projectName: null, description: "" };
  const MINE = { _id: "a4", name: "My own", scope: "user", projectId: null, projectName: null, description: "" };

  // Found by the heading beside it, not by one of its options: keying on "No default" made every
  // test in here go red when that option was removed, so one mutation lit four lamps.
  function picker() {
    const heading = screen.getByText("Default Agent");
    return heading.parentElement!.querySelector("select") as HTMLSelectElement;
  }

  it("offers this board's agents and the global ones, and no others", async () => {
    store.allAgents = [OURS, THEIRS, GLOBAL, MINE] as never;
    renderSection(true);

    const options = [...picker().querySelectorAll("option")].map((o) => o.textContent || "");
    // The control: withholding everything would satisfy the negatives on its own
    expect(options.join("|")).toContain("Ours");
    expect(options.join("|")).toContain("Default");
    expect(options.join("|")).not.toContain("Theirs");
    expect(options.join("|")).not.toContain("My own");
  });

  it("says what no default means instead of showing an empty box", async () => {
    store.allAgents = [GLOBAL] as never;
    renderSection(true);

    const select = picker();
    expect(select.value).toBe("");
    expect(select.selectedOptions[0]?.textContent).toContain("No default");
  });

  // BP-740: staged behind the page's Save bar like every other control on it
  const register = vi.fn();
  const agentGroup = () =>
    register.mock.calls.map(([group]) => group).filter((g) => g.id === "workers-agent").at(-1);

  function renderRegistered(over: Partial<ApiProject> = {}) {
    return render(
      <SettingsProvider register={register} unregister={vi.fn()}>
        <WorkersSection
          projectId="TP"
          project={project(over)}
          patchProject={vi.fn()}
          replaceProject={vi.fn()}
          isAdmin
          stats={null}
        />
      </SettingsProvider>
    );
  }

  beforeEach(() => register.mockReset());

  it("writes nothing when changed, and counts as an unsaved change until saved", async () => {
    store.allAgents = [OURS, GLOBAL] as never;
    renderRegistered();

    fireEvent.change(picker(), { target: { value: "a1" } });

    await waitFor(() => expect(agentGroup()?.count).toBe(1));
    expect(api.put).not.toHaveBeenCalled();

    await agentGroup().save();

    expect(api.put).toHaveBeenCalledWith("/api/projects/TP/agent", { agentId: "a1" });
    await waitFor(() => expect(agentGroup()?.count).toBe(0));
  });

  it("goes back to the saved agent on Discard", async () => {
    store.allAgents = [OURS, GLOBAL] as never;
    renderRegistered({ worker: { ...project().worker!, agent: "a3" } } as Partial<ApiProject>);

    fireEvent.change(picker(), { target: { value: "a1" } });
    await waitFor(() => expect(agentGroup()?.count).toBe(1));

    agentGroup().discard();

    await waitFor(() => expect(picker().value).toBe("a3"));
    await waitFor(() => expect(agentGroup()?.count).toBe(0));
  });

  it("can be cleared once one is set", async () => {
    store.allAgents = [GLOBAL] as never;
    renderRegistered({ worker: { ...project().worker!, agent: "a3" } } as Partial<ApiProject>);

    const select = picker();
    expect(select.value).toBe("a3");

    // Through the option a person can actually pick. `fireEvent.change` with a raw value sets the
    // select directly and works even when no such option is rendered — which left this green with
    // the "No default" option deleted, proving only that the handler forwards its argument.
    const clearOption = [...select.querySelectorAll("option")].find((o) => o.value === "");
    expect(clearOption, "there is no option a person could pick to clear it").toBeTruthy();
    fireEvent.change(select, { target: { value: clearOption!.value } });
    await waitFor(() => expect(agentGroup()?.count).toBe(1));
    await agentGroup().save();

    expect(api.put).toHaveBeenCalledWith("/api/projects/TP/agent", { agentId: "" });
  });

  describe("before the agent list has answered", () => {
    const withDefault = { worker: { ...project().worker!, agent: "a1" } } as Partial<ApiProject>;

    it("does not claim there is no default while the list loads", () => {
      store.loading = true;
      renderSection(true, withDefault);

      expect(picker().selectedOptions[0]?.textContent).toBe("Loading…");
      expect(picker().disabled).toBe(true);
      expect(picker().getAttribute("aria-busy")).toBe("true");
      expect(screen.queryByTestId("default-agent-unread")).toBeNull();
    });

    it("says the list failed, offers it again, and keeps the default out of reach of a save", async () => {
      store.failed = true;
      renderRegistered(withDefault);

      expect(picker().selectedOptions[0]?.textContent).not.toContain("No default");
      expect(picker().value).toBe("a1");
      expect(picker().disabled).toBe(true);
      const alert = screen.getByTestId("default-agent-unread");
      expect(alert.textContent).toMatch(/could not be loaded/);
      fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
      expect(store.retry).toHaveBeenCalledOnce();
      expect(agentGroup()?.count ?? 0).toBe(0);
    });

    it("shows the retry as running while it runs", () => {
      store.failed = true;
      store.loading = true;
      renderSection(true, withDefault);

      const button = within(screen.getByTestId("default-agent-unread")).getByRole("button");
      expect(button.textContent).toBe("Retrying…");
    });

    // The control: an answered list is the picker again, and names the default it holds
    it("names the default and is the picker once the list answers", () => {
      store.allAgents = [OURS, GLOBAL] as never;
      renderSection(true, withDefault);

      expect(picker().selectedOptions[0]?.textContent).toBe("Ours");
      expect(picker().disabled).toBe(false);
      expect(screen.queryByTestId("default-agent-unread")).toBeNull();
    });
  });

  it("does not show a default this board no longer offers as no default", () => {
    store.allAgents = [GLOBAL] as never;
    renderSection(true, { worker: { ...project().worker!, agent: "gone" } } as Partial<ApiProject>);

    expect(picker().value).toBe("gone");
    expect(picker().selectedOptions[0]?.textContent).toContain("no longer offers");
  });

  it("describes only a default it offers, not one from another board", () => {
    store.allAgents = [{ ...THEIRS, description: "Runs on the other board" }, GLOBAL] as never;
    renderSection(true, { worker: { ...project().worker!, agent: THEIRS._id } } as Partial<ApiProject>);

    expect(picker().selectedOptions[0]?.textContent).toContain("no longer offers");
    expect(screen.queryByText(/Runs on the other board/)).toBeNull();
  });

  it("says why a save was refused, and keeps the choice to try again", async () => {
    store.allAgents = [OURS, GLOBAL] as never;
    api.put.mockRejectedValueOnce(new Error("That agent has nothing in it yet"));
    renderRegistered();

    fireEvent.change(picker(), { target: { value: "a1" } });
    await waitFor(() => expect(agentGroup()?.count).toBe(1));
    await agentGroup().save();

    expect(toast.mock.calls[0][0]).toContain("nothing in it yet");
    expect(picker().value).toBe("a1");
    expect(agentGroup()?.count).toBe(1);
  });
});

// BP-736: the project's owner manages this section; an instance admin keeps a lock over it.
describe("WorkersSection for a project owner who is not an admin", () => {
  const register = vi.fn();

  function renderWith(isAdmin: boolean, over: Partial<ApiProject> = {}) {
    return render(
      <SettingsProvider register={register} unregister={vi.fn()}>
        <WorkersSection
          projectId="TP"
          project={project(over)}
          patchProject={vi.fn()}
          replaceProject={vi.fn()}
          isAdmin={isAdmin}
          stats={null}
        />
      </SettingsProvider>
    );
  }

  const enableSwitch = () =>
    screen.getByRole("switch", { name: /let workers run tasks for this project/i }) as HTMLInputElement;
  const latestGroup = () => register.mock.calls.at(-1)![0];

  beforeEach(() => register.mockReset());

  it("lets the owner switch workers on and saves it", async () => {
    api.put.mockResolvedValue(project({ worker: { ...project().worker, enabled: true } }));
    renderWith(false);

    expect(enableSwitch().disabled).toBe(false);
    fireEvent.click(enableSwitch());
    await latestGroup().save();

    expect(api.put).toHaveBeenCalledWith("/api/projects/TP", { worker: { enabled: true } });
  });

  it("lets the owner edit the timeouts and the base branch", () => {
    renderWith(false);

    expect((screen.getByLabelText("Base Branch") as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByLabelText("Timeout for One Step (ms)") as HTMLInputElement).disabled).toBe(false);
  });

  it("lets the owner pick the default agent", () => {
    renderWith(false);

    expect((screen.getByLabelText("Default Agent") as HTMLSelectElement).disabled).toBe(false);
  });

  it("keeps every control read-only for somebody who cannot administer the project", () => {
    renderWith(false, { canAdmin: false, permissions: [...WORK_PERMISSIONS] });

    expect(enableSwitch().disabled).toBe(true);
    expect((screen.getByLabelText("Base Branch") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText("Default Agent") as HTMLSelectElement).disabled).toBe(true);
  });

  it("does not ask the instance-admin fleet endpoint, which would refuse the owner", () => {
    renderWith(false);

    expect(api.get).not.toHaveBeenCalledWith("/api/admin/workers");
    expect(screen.queryByText("Machines Offering This Repository")).toBeNull();
  });

  it("offers the owner no lock switch", () => {
    renderWith(false);

    expect(screen.queryByRole("switch", { name: /lock workers off/i })).toBeNull();
  });

  it("says the instance lock is on and holds the owner's switch off", () => {
    renderWith(false, { worker: { ...project().worker, enabled: false, lockedByInstance: true } });

    expect(screen.getByTestId("workers-locked").textContent).toMatch(/admin has locked workers off/i);
    expect(enableSwitch().disabled).toBe(true);
  });

  it("still lets the owner switch runs off under the lock, and saves it", async () => {
    api.put.mockResolvedValue(project({ worker: { ...project().worker, enabled: false, lockedByInstance: true } }));
    renderWith(false, { worker: { ...project().worker, enabled: true, lockedByInstance: true } });

    expect(enableSwitch().disabled).toBe(false);
    fireEvent.click(enableSwitch());
    await latestGroup().save();

    expect(api.put).toHaveBeenCalledWith("/api/projects/TP", { worker: { enabled: false } });
  });

  // Judged on what is stored, not the draft: flipping it off must not lock the owner out of undoing it
  it("lets the owner flip the switch back on before saving, having flipped it off under the lock", () => {
    renderWith(false, { worker: { ...project().worker, enabled: true, lockedByInstance: true } });

    fireEvent.click(enableSwitch());
    expect(enableSwitch().checked).toBe(false);
    expect(enableSwitch().disabled).toBe(false);
    fireEvent.click(enableSwitch());

    expect(enableSwitch().checked).toBe(true);
  });

  it("leaves an admin's own switch usable under the lock", () => {
    renderWith(true, { worker: { ...project().worker, enabled: false, lockedByInstance: true } });

    expect(enableSwitch().disabled).toBe(false);
  });

  it("lets an admin lift the lock from the screen", async () => {
    api.put.mockResolvedValue(project({ worker: { ...project().worker, lockedByInstance: false } }));
    renderWith(true, { worker: { ...project().worker, enabled: true, lockedByInstance: true } });
    const lock = screen.getByRole("switch", { name: /lock workers off for this project/i }) as HTMLInputElement;

    expect(lock.checked).toBe(true);
    fireEvent.click(lock);
    await latestGroup().save();

    expect(api.put).toHaveBeenCalledWith("/api/projects/TP", { worker: { lockedByInstance: false } });
  });

  it("gives an admin the lock, and saves it", async () => {
    api.put.mockResolvedValue(project({ worker: { ...project().worker, lockedByInstance: true } }));
    renderWith(true);

    fireEvent.click(screen.getByRole("switch", { name: /lock workers off for this project/i }));
    await latestGroup().save();

    expect(api.put).toHaveBeenCalledWith("/api/projects/TP", { worker: { lockedByInstance: true } });
  });
});

describe("an agent that fixes failed CI, on a board where it cannot (BP-1274)", () => {
  const follows = { _id: "a1", name: "Ship", scope: "global", projectId: null, followUp: true };
  const line = () => screen.queryByTestId("workers-no-follow-up")?.textContent ?? "";

  it.each<[string, Partial<ApiProject>, string]>([
    ["with no GitHub token", {}, "Failed CI is not sent back: this board has no GitHub token."],
    ["on GitLab", { repositoryUrl: "https://gitlab.com/acme/api", githubTokenSet: true }, "Failed CI is not sent back: it works on GitHub only."],
    [
      "with several repositories",
      { githubTokenSet: true, repositories: [{ name: "api", url: "https://github.com/acme/api" }, { name: "web", url: "https://github.com/acme/web" }] as ApiProject["repositories"] },
      "Failed CI is not sent back: this board has several repositories.",
    ],
    ["that can", { githubTokenSet: true }, ""],
  ])("says why on a board %s", (_, over, said) => {
    store.allAgents = [follows];
    renderSection(false, over);
    expect(line()).toBe(said);
  });

  it.each([
    ["no agent does it", { ...follows, followUp: false }],
    ["only another board's agent does", { ...follows, scope: "project", projectId: "elsewhere" }],
  ])("says nothing where %s", (_, agent) => {
    store.allAgents = [agent];
    renderSection(false);
    expect(line()).toBe("");
  });
});
