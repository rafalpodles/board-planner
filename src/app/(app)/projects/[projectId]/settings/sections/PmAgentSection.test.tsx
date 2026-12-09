// @vitest-environment happy-dom
import { PERMISSIONS, WORK_PERMISSIONS } from "@/lib/permissions";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { PmAgentSection } from "./PmAgentSection";
import { SettingsProvider } from "@/components/settings/settings-context";
import { ApiProject } from "@/types";

const { api, toast } = vi.hoisted(() => ({
  // `get` reads today's PM spend on mount (BP-284). Rejecting rather than resolving keeps these
  // cases about what they were about: the section renders its settings whether or not the number
  // is available, which is the behaviour the catch beside the call exists for.
  api: {
    post: vi.fn(),
    put: vi.fn(),
    // Typed rather than inferred: inferring from the rejecting default makes the resolved type
    // `never`, so a case that wants to stub a real usage body cannot say so
    get: vi.fn<() => Promise<unknown>>(() => Promise.reject(new Error("not stubbed here"))),
  },
  toast: vi.fn(),
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ isAdmin: true }) }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast }) }));

function project(over: Partial<ApiProject> = {}): ApiProject {
  return {
    _id: "p1",
    key: "TP",
    name: "Test Project",
    description: "",
    icon: "",
    canAdmin: true, permissions: [...PERMISSIONS],
    pmAvailable: true,
    pm: {
      enabled: true,
      model: "",
      contextNotes: "",
      links: [],
      mcpServers: [
        {
          name: "jira",
          url: "https://mcp.jira.example/mcp",
          authType: "bearer",
          allowWrites: false,
          toolAllowlist: [],
          enabled: true,
          hasAuthToken: true,
        },
        {
          name: "notion",
          url: "https://mcp.notion.example/mcp",
          authType: "oauth",
          allowWrites: false,
          toolAllowlist: [],
          enabled: true,
          hasAuthToken: false,
          oauthStatus: "connected",
          oauthClientId: "",
        },
      ],
    },
    ...over,
  } as ApiProject;
}

const register = vi.fn();

/** What the Save bar has been told: the newest registration's dirty-field count. */
const dirtyCount = () => register.mock.calls.at(-1)?.[0]?.count;

function renderSection(isAdmin: boolean, over: Partial<ApiProject> = {}) {
  return render(
    <SettingsProvider register={register} unregister={vi.fn()}>
      <PmAgentSection
        projectId="p1"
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
  register.mockClear();
  api.post.mockReset();
  api.put.mockReset();
  toast.mockReset();
});
afterEach(cleanup);

describe("PmAgentSection MCP connections — owner (not admin)", () => {
  it("shows Connect, Reconnect, Disconnect and Test connection, one named per server", () => {
    renderSection(false);

    // BP-510: two servers put two buttons called "Test connection" on the card, and nothing in
    // either name said which server it would reach
    expect(screen.getByRole("button", { name: "Test connection for jira" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Test connection for notion" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconnect notion" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect notion" })).toBeTruthy();
  });

  it("shows each server's name as read-only text instead of an editable field", () => {
    renderSection(false);

    expect(screen.getByText("jira")).toBeTruthy();
    expect(screen.getByText("notion")).toBeTruthy();
    expect(screen.queryByPlaceholderText("name (slug, e.g. notion)")).toBeNull();
  });

  it("hides the server-definition inputs and lifecycle controls", () => {
    renderSection(false);

    expect(screen.queryByPlaceholderText("https://mcp.example.com/mcp")).toBeNull();
    expect(screen.queryByPlaceholderText("Token set. Leave empty to keep")).toBeNull();
    expect(screen.queryByPlaceholderText("Tool allowlist, comma-separated (empty = all)")).toBeNull();
    expect(screen.queryByLabelText("Enabled")).toBeNull();
    expect(screen.queryByLabelText("Allow writes")).toBeNull();
    // Named per row since BP-510, so this asks for the name the admin case asserts is there
    expect(screen.queryByLabelText("Remove jira")).toBeNull();
    expect(screen.queryByLabelText(/^Remove /)).toBeNull();
    expect(screen.queryByRole("button", { name: "Add MCP server" })).toBeNull();
  });
});

describe("PmAgentSection MCP connections — admin", () => {
  it("shows the server-definition inputs alongside Connect/Disconnect/Test", () => {
    renderSection(true);

    expect(screen.getByDisplayValue("jira")).toBeTruthy();
    expect(screen.getByDisplayValue("https://mcp.jira.example/mcp")).toBeTruthy();
    expect(screen.getByPlaceholderText("Token set. Leave empty to keep")).toBeTruthy();
    expect(screen.getAllByPlaceholderText("Tool allowlist, comma-separated (empty = all)")).toHaveLength(2);
    expect(screen.getAllByLabelText("Enabled")).toHaveLength(2);
    expect(screen.getAllByLabelText("Allow writes")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Add MCP server" })).toBeTruthy();

    expect(screen.getByRole("button", { name: "Test connection for jira" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Test connection for notion" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Reconnect notion" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Disconnect notion" })).toBeTruthy();
  });

  // The positive half of the non-admin case above: these exist here, named per row, so that
  // `queryByLabelText("Remove jira") === null` there is a real absence and not a stale name
  it("names each row's inputs and its remove button after that server", () => {
    renderSection(true);

    expect(screen.getByLabelText("Name for jira")).toBeTruthy();
    expect(screen.getByLabelText("URL for notion")).toBeTruthy();
    expect(screen.getByLabelText("Remove jira")).toBeTruthy();
    expect(screen.getByLabelText("Remove notion")).toBeTruthy();
  });
});

describe("PmAgentSection MCP connections — plain member (neither owner nor admin)", () => {
  it("renders nothing, since project.canAdmin gates the whole card", () => {
    renderSection(false, { canAdmin: false, permissions: [...WORK_PERMISSIONS] });

    expect(screen.queryByText("MCP connections")).toBeNull();
  });
});

/**
 * BP-453. The day's usage counts from midnight in the board's own zone, so the line has to name the zone the SERVER will
 * actually use: `day-usage.ts` falls back when the stored one is unreadable, and a truthiness check here would announce a zone
 * nothing counts in.
 */
describe("the day's usage line", () => {
  // Cast because `timezone` is a required string on the type and the row this covers has none —
  // a document written before the field existed, which is exactly the case being asserted.
  const withZone = (timezone: string | undefined) =>
    ({
      autonomy: {
        dailyReview: false,
        reviewHour: 9,
        reviewIntervalHours: 24,
        timezone,
        handleNeedsHumanReview: false,
        lastReviewSlot: "",
      },
    }) as unknown as Pick<NonNullable<ApiProject["pm"]>, "autonomy">;

  const USAGE = { turns: 3, calls: 12, tokens: 120_000, promptTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, stepLimitHits: 0, maxCallsPerTurn: 15 };

  beforeEach(() => {
    api.get.mockResolvedValue(USAGE);
  });
  afterEach(() => {
    api.get.mockImplementation(() => Promise.reject(new Error("not stubbed here")));
  });

  it("names the board's own zone", async () => {
    renderSection(true, { pm: { ...project().pm!, ...withZone("Asia/Tokyo") } });

    expect(await screen.findByText(/from midnight in Asia\/Tokyo/)).toBeTruthy();
  });

  // The legacy row `validatePmConfig` would refuse on write but which predates it. The server
  // counts in Europe/Warsaw for this board; the line must not claim otherwise.
  it("names the fallback when the stored zone is one the server cannot read", async () => {
    renderSection(true, { pm: { ...project().pm!, ...withZone("Warsaw") } });

    expect(await screen.findByText(/from midnight in Europe\/Warsaw/)).toBeTruthy();
    expect(screen.queryByText(/midnight in Warsaw:/)).toBeNull();
  });

  it("names the fallback when the board never stored one at all", async () => {
    renderSection(true, { pm: { ...project().pm!, ...withZone(undefined) } });

    expect(await screen.findByText(/from midnight in Europe\/Warsaw/)).toBeTruthy();
  });

  it("offers no cap to set: the allowance is the organisation's, counted by the gateway", async () => {
    renderSection(true);

    await screen.findByTestId("pm-usage-today");
    expect(screen.queryByLabelText(/Turns per day/)).toBeNull();
    expect(screen.queryByLabelText(/Tokens per day/)).toBeNull();
  });
});

/**
 * BP-574. Disconnect committed the WHOLE live draft, and `useDraft.commit` moves the baseline as
 * well as the value — so every unsaved edit in the PM section was adopted as saved. Nothing had
 * been sent: the Save bar disappeared, the typed text stayed on screen looking saved, and Discard
 * could no longer rewind it because the baseline was now the edits.
 */
describe("disconnecting an OAuth server", () => {
  const notes = () => screen.getByLabelText(/Project context/i);

  it("leaves an unrelated unsaved edit dirty and still on screen", async () => {
    renderSection(true);
    api.post.mockResolvedValue({ ok: true });

    fireEvent.change(notes(), { target: { value: "something the admin typed" } });
    expect(dirtyCount()).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Disconnect notion" }));

    await waitFor(() => expect(toast).toHaveBeenCalledWith("OAuth connection removed", "success"));
    expect(dirtyCount()).toBe(1);
    expect((notes() as HTMLTextAreaElement).value).toBe("something the admin typed");
  });

  /**
   * The other half, and the reason the broken line was written: the connection is already gone on
   * the server, so the status must not be a dirty edit Discard can undo.
   */
  it("does not itself make the form dirty", async () => {
    renderSection(true);
    api.post.mockResolvedValue({ ok: true });

    fireEvent.click(screen.getByRole("button", { name: "Disconnect notion" }));

    await waitFor(() => expect(toast).toHaveBeenCalledWith("OAuth connection removed", "success"));
    expect(dirtyCount()).toBe(0);
  });

  // The control: a refused disconnect changes nothing at all
  it("leaves the row alone when the server refuses", async () => {
    renderSection(true);
    api.post.mockRejectedValue(new Error("nope"));

    fireEvent.change(notes(), { target: { value: "typed" } });
    fireEvent.click(screen.getByRole("button", { name: "Disconnect notion" }));

    await waitFor(() => expect(toast).toHaveBeenCalledWith("nope", "error"));
    expect(dirtyCount()).toBe(1);
    expect(screen.getByRole("button", { name: "Disconnect notion" })).toBeTruthy();
  });
});

/**
 * BP-574. The budget's de-duplication searched the unfiltered row list, so a disabled row sharing
 * an identity with an enabled one made the enabled row's contribution vanish — and with it the
 * flood warning, which is the whole point of the feature.
 */
describe("the flood warning's arithmetic", () => {
  const twins = (first: Partial<Record<string, unknown>>, second: Partial<Record<string, unknown>>) =>
    ({
      pm: {
        enabled: true,
        model: "",
        contextNotes: "",
        links: [],
        mcpServers: [
          {
            name: "notion",
            url: "https://mcp.notion.example/mcp",
            authType: "none",
            allowWrites: true,
            toolAllowlist: [],
            hasAuthToken: false,
            ...first,
          },
          {
            name: "notion",
            url: "https://mcp.notion.example/mcp",
            authType: "none",
            allowWrites: true,
            toolAllowlist: [],
            hasAuthToken: false,
            ...second,
          },
        ],
      },
    }) as unknown as Partial<ApiProject>;

  const tools = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ name: `list_thing_${i}`, description: "d", readSafe: true }));

  async function warningAfterProbe(over: Partial<ApiProject>) {
    api.post.mockResolvedValue({ count: 45, tools: tools(45) });
    renderSection(true, over);
    await waitFor(() => expect(api.post).toHaveBeenCalled());
    return screen.queryByTestId("mcp-tool-budget-warning");
  }

  it("is not silenced by a disabled row that shares an enabled row's identity", async () => {
    const warning = await warningAfterProbe(twins({ enabled: false }, { enabled: true }));

    await waitFor(() => expect(screen.getByTestId("mcp-tool-budget-warning")).toBeTruthy());
    expect(warning ?? screen.getByTestId("mcp-tool-budget-warning")).toBeTruthy();
  });

  // The control: two ENABLED twins really do share one catalogue and must be counted once, which
  // is what the de-duplication was added for
  it("counts one catalogue once when two enabled rows share it", async () => {
    await warningAfterProbe(twins({ enabled: true }, { enabled: true }));

    await waitFor(() =>
      expect(screen.getByTestId("mcp-tool-budget-warning").textContent).toContain("45 MCP tools")
    );
  });
});

/**
 * The narrower window the first fix left open: a disconnect awaits a round trip, and the writes
 * that follow it must not rewind to the arrays captured when the button was clicked (BP-574
 * review).
 */
describe("editing while a disconnect is in flight", () => {
  it("keeps what was typed during the round trip", async () => {
    renderSection(true);
    let land: (value: unknown) => void = () => {};
    api.post.mockImplementation(() => new Promise((resolve) => (land = resolve)));

    fireEvent.click(screen.getByRole("button", { name: "Disconnect notion" }));
    fireEvent.change(screen.getByLabelText("Tool allowlist for jira"), {
      target: { value: "typed_during_the_flight" },
    });

    land({ ok: true });
    await waitFor(() => expect(toast).toHaveBeenCalledWith("OAuth connection removed", "success"));

    expect((screen.getByLabelText("Tool allowlist for jira") as HTMLInputElement).value).toBe(
      "typed_during_the_flight"
    );
    expect(dirtyCount()).toBe(1);
  });
});

/**
 * The half of the behaviour `rebase` exists for, and which the dirty-count test alone cannot see:
 * the connection is destroyed server-side, so Discard must not put "Connected" back.
 */
describe("Discard after a disconnect", () => {
  // Regression guard rather than a red test: the old `commit` moved the baseline too, so this
  // held before the fix as well. Kept because `rebase` is the only thing holding it now.
  it("does not resurrect the connection", async () => {
    renderSection(true);
    api.post.mockResolvedValue({ ok: true });

    fireEvent.click(screen.getByRole("button", { name: "Disconnect notion" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("OAuth connection removed", "success"));
    expect(screen.queryByRole("button", { name: "Disconnect notion" })).toBeNull();

    register.mock.calls.at(-1)?.[0]?.discard?.();

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Disconnect notion" })).toBeNull()
    );
    // The control: Connect is what an unconfigured row offers, so the row is still there
    expect(screen.getByRole("button", { name: "Connect notion" })).toBeTruthy();
  });
});

/**
 * The two windows the round trip opens, neither of which the first fixes covered (BP-574 review 2).
 */
describe("the rows moving under a disconnect", () => {
  it("disconnects the row it was asked about, not whoever took its position", async () => {
    renderSection(true, {
      pm: {
        enabled: true,
        model: "",
        contextNotes: "",
        links: [],
        mcpServers: [
          { name: "spare", url: "https://a.example/mcp", authType: "none", allowWrites: false, toolAllowlist: [], enabled: true, hasAuthToken: false },
          { name: "notion", url: "https://n.example/mcp", authType: "oauth", allowWrites: false, toolAllowlist: [], enabled: true, hasAuthToken: false, oauthStatus: "connected", oauthClientId: "" },
          { name: "linear", url: "https://l.example/mcp", authType: "oauth", allowWrites: false, toolAllowlist: [], enabled: true, hasAuthToken: false, oauthStatus: "connected", oauthClientId: "" },
        ],
      },
    } as unknown as Partial<ApiProject>);

    let land: (value: unknown) => void = () => {};
    api.post.mockImplementation(() => new Promise((resolve) => (land = resolve)));

    fireEvent.click(screen.getByRole("button", { name: "Disconnect notion" }));
    // The row above it goes away while the request is in flight, so every later index shifts
    fireEvent.click(screen.getByRole("button", { name: "Remove spare" }));

    land({ ok: true });
    await waitFor(() => expect(toast).toHaveBeenCalledWith("OAuth connection removed", "success"));

    expect(screen.queryByRole("button", { name: "Disconnect notion" })).toBeNull();
    // The control: linear, which took notion's old position, is untouched and still connected
    expect(screen.getByRole("button", { name: "Disconnect linear" })).toBeTruthy();
  });

  it("does not roll back a save that landed during the round trip", async () => {
    renderSection(true);
    let landDisconnect: (value: unknown) => void = () => {};
    api.post.mockImplementation(() => new Promise((resolve) => (landDisconnect = resolve)));

    fireEvent.click(screen.getByRole("button", { name: "Disconnect notion" }));
    fireEvent.change(screen.getByLabelText(/Project context/i), { target: { value: "saved text" } });
    expect(dirtyCount()).toBe(1);

    // A save completes while the disconnect is still out
    api.put.mockResolvedValue({
      _id: "p1",
      key: "TP",
      name: "Test Project",
      canAdmin: true, permissions: [...PERMISSIONS],
      pmAvailable: true,
      pm: { enabled: true, model: "", contextNotes: "saved text", links: [], mcpServers: [] },
    });
    await register.mock.calls.at(-1)![0].save();
    await waitFor(() => expect(dirtyCount()).toBe(0));

    landDisconnect({ ok: true });
    await waitFor(() => expect(toast).toHaveBeenCalledWith("OAuth connection removed", "success"));

    // A baseline captured before the save would come back here and make every saved field dirty
    expect(dirtyCount()).toBe(0);
  });
});

// BP-652
describe("when the PM agent cannot run for want of a key", () => {
  const renderUnavailable = (over: Partial<ApiProject>) => renderSection(true, { pmAvailable: false, ...over });

  it("offers a Free organisation its own key or Pro, not an environment variable", () => {
    renderUnavailable({ pmNeedsPlan: true });

    expect(screen.getByTestId("ai-needs-key").textContent).toMatch(/The PM agent runs on your own OpenRouter key on the Free plan/);
    expect(screen.queryByText(/OPENROUTER_API_KEY/)).toBeNull();
  });

  it("says the operator has switched its key off, which is not a plan that is missing", () => {
    renderUnavailable({ pmLocked: true });

    expect(screen.getByTestId("ai-locked").textContent).toMatch(/The PM agent is switched off for this organisation by the operator/);
    expect(screen.queryByTestId("ai-needs-key")).toBeNull();
  });

  it("says a stored key that cannot be read has to be entered again", () => {
    renderUnavailable({ pmKeyUnreadable: true });

    expect(screen.getByTestId("ai-key-unreadable").textContent).toMatch(/stored AI key cannot be read/);
  });

  it("tells an instance with no key to set it, or to have an admin add one", () => {
    renderUnavailable({});

    expect(screen.getByText(/environment variable on the server/).textContent).toMatch(/Settings → AI key/);
  });
});

/**
 * BP-568. Today's spend read as if every token were a cold prompt, because the provider's cache
 * figures were dropped before they ever reached this screen — so the one number an operator sets
 * a budget from could not tell a cache hit from a miss.
 */
describe("PmAgentSection — what today's tokens actually cost", () => {
  const usage = (over: Record<string, unknown> = {}) => ({
    turns: 3,
    calls: 12,
    tokens: 120_000,
    // What a cache read is a share of. The day's total is larger because the model also wrote.
    promptTokens: 100_000,
    cachedTokens: 90_000,
    cacheWriteTokens: 0,
    stepLimitHits: 0,
    maxCallsPerTurn: 15,
    ...over,
  });

  const cacheLine = async () => {
    const line = await screen.findByTestId("pm-usage-cache");
    return line.textContent ?? "";
  };

  // Thousands separators follow the runner's locale — " " under pl-PL, "," under en-US — and a
  // test may not assume which machine it is on. The figure is the claim, not its punctuation.
  //
  // Compared WHOLE, never with `toContain`: a strip of the sentence is every number in it run
  // together, so "9000075" contains "90000" and also contains "900" — and a component rendering
  // ten times the value would satisfy a substring match.
  const figuresIn = async () => (await cacheLine()).replace(/\D/g, "");

  // `api.get` is stubbed per case here; without this the last stub outlives the block, because
  // `vi.clearAllMocks` clears calls and not behaviour
  afterEach(() => {
    api.get.mockImplementation(() => Promise.reject(new Error("not stubbed here")));
  });

  it("says how much of the day the provider served from its own cache", async () => {
    api.get.mockResolvedValue(usage());

    renderSection(true);

    expect(await figuresIn()).toBe("9000010000090");
    expect(await cacheLine()).toContain("90%");
    // The denominator is on the line, so the reader can check the percentage without leaving it
    expect(await cacheLine()).toContain("prompt tokens");
    // Beside the total it is part of, not instead of it — read off the totals line, which is a
    // different element from the one under test
    const totals = (await screen.findByTestId("pm-usage-totals")).textContent ?? "";
    expect(totals.replace(/\D/g, "")).toContain("120000");
  });

  /**
   * The case the whole ticket exists for, and the one a "hide it when it is zero" rule would
   * swallow: a deployment whose caching is not working looks exactly like one that was never
   * measured unless the screen says nothing was cached.
   */
  it("says nothing was cached rather than going quiet about it", async () => {
    api.get.mockResolvedValue(usage({ cachedTokens: 0 }));

    renderSection(true);

    // "0 of the day's 100,000 prompt tokens (0%)" — the whole strip, so a rendered non-zero
    // cannot hide inside it
    expect(await figuresIn()).toBe("01000000");
  });

  it("mentions cache writes only when the provider charged for some", async () => {
    api.get.mockResolvedValue(usage({ cacheWriteTokens: 4_000 }));

    renderSection(true);

    expect(await figuresIn()).toBe("90000100000904000");
    expect(await cacheLine()).toContain("written");
  });

  it("keeps quiet about writes when there were none", async () => {
    api.get.mockResolvedValue(usage());

    renderSection(true);

    expect(await cacheLine()).not.toContain("written");
  });

  /**
   * 2,000 of 3,000 is 66.67%, which rounds to 67 and truncates to 66 — the only shape of input
   * that can tell the two apart. Every other case in this file lands on a whole number, so the
   * rounding was free to be anything.
   */
  it("rounds the share rather than truncating it", async () => {
    api.get.mockResolvedValue(usage({ tokens: 3_000, promptTokens: 3_000, cachedTokens: 2_000 }));

    renderSection(true);

    expect(await cacheLine()).toContain("67%");
  });

  /**
   * The two numbers come from a provider, and nothing obliges it to report a cache read that it
   * also counted as a prompt token. "450% were read from the provider's cache" reads as a broken
   * product rather than as a broken provider, so the share is clamped (BP-568 review).
   */
  it("never claims more was cached than was spent, whatever the provider reports", async () => {
    api.get.mockResolvedValue(usage({ tokens: 20_000, promptTokens: 20_000, cachedTokens: 90_000 }));

    renderSection(true);

    expect(await figuresIn()).toBe("9000020000100");
    expect(await cacheLine()).not.toContain("450%");
  });

  /**
   * A provider that reports `total_tokens` and no `prompt_tokens` leaves the denominator at zero
   * while the day plainly had spend. Gating the line on the denominator would make it vanish for
   * that instance permanently — the same "goes quiet" failure the case above forbids, reached from
   * a different direction. It stays, minus the percentage it cannot compute (BP-568 review).
   */
  it("keeps the line, without a share, when the provider reported no prompt total", async () => {
    api.get.mockResolvedValue(usage({ tokens: 18_000, promptTokens: 0, cachedTokens: 4_000 }));

    renderSection(true);

    expect(await cacheLine()).toContain("no prompt total");
    expect(await cacheLine()).not.toContain("%");
    // The control: the figure it does have is still there, so the line is informative rather than
    // merely present
    expect(await figuresIn()).toBe("4000");
  });

  // A day with no turns divides by zero. "NaN%" on a settings screen is how that would read.
  it("says nothing at all on a day with no spend", async () => {
    api.get.mockResolvedValue(
      usage({ tokens: 0, promptTokens: 0, cachedTokens: 0, calls: 0, turns: 0 })
    );

    renderSection(true);

    // The control: the panel itself rendered, so the absence below is the cache line and not the
    // whole section failing to load
    await screen.findByTestId("pm-usage-today");
    expect(screen.queryByTestId("pm-usage-cache")).toBeNull();
  });
});

/**
 * BP-1176. These routes answer 502 when the MCP server refuses, and a 502 the shell is not told is
 * relayed reads as this instance's outage: a saved server answering 401 put the database banner up
 * every time an admin opened Settings.
 */
describe("an MCP server's refusal is not this instance's outage", () => {
  it("marks the probe an admin's visit sends as relayed", async () => {
    api.post.mockResolvedValue({ tools: [] });
    renderSection(true);

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(
        "/api/projects/p1/pm/mcp-test",
        { name: "jira", url: "https://mcp.jira.example/mcp", authType: "bearer" },
        { relayed: true }
      )
    );
  });

  it("marks Test connection as relayed", async () => {
    api.post.mockResolvedValue({ count: 0, tools: [] });
    renderSection(false);

    fireEvent.click(screen.getByRole("button", { name: "Test connection for jira" }));

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(
        "/api/projects/p1/pm/mcp-test",
        expect.objectContaining({ name: "jira" }),
        { relayed: true }
      )
    );
  });

  it("marks the start of an OAuth connection as relayed", async () => {
    api.put.mockResolvedValue(project());
    api.post.mockResolvedValue({ authorizationUrl: "#authorize" });
    renderSection(false);

    fireEvent.click(screen.getByRole("button", { name: "Reconnect notion" }));

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith("/api/projects/p1/pm/mcp-oauth/start", { name: "notion" }, { relayed: true })
    );
  });
});
