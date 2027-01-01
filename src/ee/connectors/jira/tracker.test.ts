import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectorRefusal } from "../sync";
import { ItemRefusal, Unconfirmed } from "../tracker/tracker";

const safeFetch = vi.fn<(url: string, init: RequestInit, options: object) => Promise<Response>>();
vi.mock("@/lib/safe-fetch", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/safe-fetch")>()), safeFetch }));

const { changedSinceJql, jiraTracker } = await import("./tracker");

const ACCOUNT = { host: "https://team.atlassian.net", email: "sync@example.com", token: "tok" };
const answer = (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), init);
const status = (id: string, name: string, key: string) => ({ id, name, statusCategory: { key } });
const issue = (over: object = {}) => ({
  id: "10001",
  key: "ABC-1",
  fields: {
    summary: "Fix the login",
    description: "h2. Steps\n*bold*",
    status: status("3", "In Progress", "indeterminate"),
    priority: { name: "High" },
    duedate: "2027-02-01",
    issuetype: { name: "Bug" },
    created: "2026-12-01T10:00:00.000+0200",
    updated: "2026-12-02T10:00:00.000+0200",
    resolutiondate: null,
    ...over,
  },
});

async function read(since: Date | null = null) {
  const pages = [];
  for await (const page of jiraTracker(ACCOUNT, "abc").changedSince(since, new Date("2026-12-02T12:00:00Z"))) pages.push(page);
  return pages;
}

beforeEach(() => {
  safeFetch.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const NOW = Date.parse("2027-01-01T12:00:00Z");
const CONNECTED = new Date("2026-12-02T12:00:00Z");

describe("asking Jira what changed", () => {
  it("asks first for the unfinished issues and the lately finished ones, oldest change first", () => {
    expect(changedSinceJql("ABC", null, CONNECTED, NOW)).toBe('project = "ABC" AND (statusCategory != Done OR updated >= "-30d") ORDER BY updated ASC');
  });

  it("then looks back to the last change it saw and five minutes more, in minutes rather than a date in some time zone", () => {
    const since = new Date("2027-01-01T11:30:30Z");

    expect(changedSinceJql("ABC", since, CONNECTED, NOW)).toBe(
      'project = "ABC" AND (statusCategory != Done OR updated >= "-30d") AND updated >= "-35m" ORDER BY updated ASC'
    );
  });

  it("reads every page with the same question, signed in as the account", async () => {
    safeFetch
      .mockResolvedValueOnce(answer({ issues: [issue()], nextPageToken: "p2", isLast: false }))
      .mockResolvedValueOnce(answer({ issues: [], isLast: true }));

    const pages = await read();

    expect(pages.map((page) => page.length)).toEqual([1, 0]);
    const [first, second] = safeFetch.mock.calls.map(([url, init]) => ({ url, body: JSON.parse(String(init.body)), headers: init.headers }));
    expect(first.url).toBe("https://team.atlassian.net/rest/api/2/search/jql");
    expect(first.headers).toMatchObject({ Authorization: `Basic ${Buffer.from("sync@example.com:tok").toString("base64")}` });
    expect(first.body).not.toHaveProperty("nextPageToken");
    expect(second.body).toEqual({ ...first.body, nextPageToken: "p2" });
  });

  it.each([
    ["names the same next page again", () => answer({ issues: [issue()], nextPageToken: "p2" }), 2],
    ["never stops sending empty pages", (n: number) => answer({ issues: [], nextPageToken: `p${n}` }), 11],
  ])("gives up on a server that %s", async (_what, page, asked) => {
    let n = 0;
    safeFetch.mockImplementation(async () => page(++n));

    await expect(read()).rejects.toMatchObject({ status: 502 });
    expect(safeFetch).toHaveBeenCalledTimes(asked);
  });

  it("reads an issue as the board would hold it", async () => {
    safeFetch.mockResolvedValueOnce(answer({ issues: [issue()], isLast: true }));

    expect((await read())[0][0]).toMatchObject({
      id: "10001",
      key: "ABC-1",
      title: "Fix the login",
      description: expect.stringContaining("**bold**"),
      status: { id: "3", name: "In Progress", group: "active" },
      priority: "High",
      dueDate: "2027-02-01",
      type: "Bug",
      updatedAt: new Date("2026-12-02T08:00:00Z"),
      finishedAt: null,
    });
  });

  it("knows a finish only from a done status, and a status of no category as not started", async () => {
    const finished = { resolutiondate: "2026-12-02T09:00:00.000+0000" };
    safeFetch.mockResolvedValueOnce(
      answer({
        issues: [
          issue({ ...finished, status: status("5", "Done", "done") }),
          issue({ ...finished, status: status("6", "Odd", "undefined"), description: null, priority: null }),
        ],
        isLast: true,
      })
    );

    const [[done, odd]] = await read();

    expect(done.finishedAt).toEqual(new Date("2026-12-02T09:00:00Z"));
    expect(odd).toMatchObject({ finishedAt: null, description: "", priority: null, status: { group: "todo" } });
  });
});

describe("the site", () => {
  const asked = async (host: string) => {
    safeFetch.mockResolvedValueOnce(answer([]));
    const tracker = jiraTracker({ ...ACCOUNT, host }, "ABC");
    await tracker.statuses();
    return { site: tracker.site, url: safeFetch.mock.calls.at(-1)![0] };
  };

  it("is one however its address was typed or copied", async () => {
    for (const host of ["https://Team.Atlassian.net", "https://team.atlassian.net/jira/software/projects/ABC/boards/1"]) {
      expect(await asked(host)).toEqual({ site: "https://team.atlassian.net", url: "https://team.atlassian.net/rest/api/2/project/ABC/statuses" });
    }
  });

  it("keeps its path behind Atlassian's gateway", async () => {
    expect((await asked("https://api.atlassian.com/ex/jira/1234/")).url).toBe("https://api.atlassian.com/ex/jira/1234/rest/api/2/project/ABC/statuses");
  });
});

describe("the statuses of the project", () => {
  it("lists each once, though every issue type repeats them", async () => {
    const todo = status("1", "To Do", "new");
    safeFetch.mockResolvedValueOnce(answer([{ statuses: [todo, status("3", "Done", "done")] }, { statuses: [todo] }]));

    expect(await jiraTracker(ACCOUNT, "ABC").statuses()).toEqual([
      { id: "1", name: "To Do", group: "todo" },
      { id: "3", name: "Done", group: "done" },
    ]);
  });
});

describe("what goes wrong", () => {
  const failing = async (response: Response | Error, key = "ABC") => {
    if (response instanceof Error) safeFetch.mockRejectedValueOnce(response);
    else safeFetch.mockResolvedValueOnce(response);
    return jiraTracker(ACCOUNT, key).statuses().then(
      () => null,
      (err: unknown) => err as ConnectorRefusal
    );
  };

  it.each([
    [401, "did not accept the account e-mail and API token"],
    [403, "not allowed"],
    [404, "cannot see a project ABC"],
    [500, "answered 500"],
  ])("a %i is told apart", async (code, text) => {
    const err = await failing(answer({ errorMessages: ["internal detail"] }, { status: code }));

    expect(err).toBeInstanceOf(ConnectorRefusal);
    expect(err).toMatchObject({ status: 502, message: expect.stringContaining(text) });
    expect(err?.message).not.toContain("internal detail");
  });

  it("is not Jira when the answer is JSON of another shape", async () => {
    expect((await failing(answer({ hello: "world" })))?.message).toContain("is a Jira Cloud site");
    safeFetch.mockResolvedValueOnce(answer({ hello: "world" }));
    await expect(read()).rejects.toThrow("is a Jira Cloud site");
  });

  it("says when Jira will answer again", async () => {
    expect((await failing(new Response("", { status: 429, headers: { "retry-after": "42" } })))?.message).toContain("in 42 seconds");
    expect((await failing(new Response("", { status: 429 })))?.message).toContain("in a few minutes");
    expect(await failing(new Response("", { status: 429, headers: { "retry-after": "42" } }))).toMatchObject({ retryAfterMs: 42_000 });
    for (const far of ["99999999999999", "10000000000"]) {
      expect(await failing(new Response("", { status: 429, headers: { "retry-after": far } }))).toMatchObject({ retryAfterMs: 86_400_000 });
    }
  });

  it("does not pass on why the address could not be reached", async () => {
    expect((await failing(new Error("10.0.0.5 is private")))?.message).toBe("Jira could not be reached. Check the site address.");
  });

  it("says so when a page that is not Jira answers", async () => {
    expect((await failing(new Response("<html>")))?.message).toContain("could not be read");
  });

  it("refuses a project key that is not one before asking, since it goes into the search", () => {
    for (const key of ['ABC" OR project = "XYZ', "", "a b", "1AB"]) {
      expect(() => jiraTracker(ACCOUNT, key)).toThrow("project key");
    }
  });
});

describe("one issue", () => {
  const requests = () =>
    safeFetch.mock.calls.map(([url, init]) => [init.method, url.replace("https://team.atlassian.net/rest/api/2/", ""), init.body && JSON.parse(String(init.body))]);
  const refusal = (code: number, body: object) => answer(body, { status: code });
  const jira = () => jiraTracker(ACCOUNT, "ABC");

  it("is read while it is in this project, whatever its key says", async () => {
    const tracker = jira();
    safeFetch
      .mockResolvedValueOnce(answer({ ...issue({ project: { id: "7" } }), properties: { "board-planner": { task: "t1" } } }))
      .mockResolvedValueOnce(answer({ id: "7" }))
      .mockResolvedValueOnce(answer(issue({ project: { id: "8" } })));

    expect(await tracker.item("10001")).toMatchObject({ key: "ABC-1", madeFrom: "t1" });
    expect(await tracker.item("10001")).toBeNull();
    expect(requests()[0][1]).toMatch(/^issue\/10001\?fields=summary,.*project&properties=board-planner$/);
  });

  it("is null once it is gone, and a project out of sight is not taken for that", async () => {
    safeFetch.mockResolvedValueOnce(refusal(404, {}));
    expect(await jira().item("10001")).toBeNull();

    safeFetch.mockResolvedValueOnce(answer(issue({ project: { id: "7" } }))).mockResolvedValueOnce(refusal(404, {}));
    await expect(jira().item("10001")).rejects.toThrow("cannot see a project ABC");
  });

  it("is edited in Jira's own words, and only in the fields given", async () => {
    safeFetch.mockResolvedValue(new Response(null, { status: 204 }));

    expect(await jira().edit("10001", { title: "New", description: "**bold**", priority: "urgent", dueDate: null })).toEqual({});
    await jira().edit("10001", { priority: "low" });

    expect(requests()).toEqual([
      ["PUT", "issue/10001", { fields: { summary: "New", description: "*bold*", priority: { name: "Highest" }, duedate: null } }],
      ["PUT", "issue/10001", { fields: { priority: { name: "Low" } } }],
    ]);
  });

  it("is edited again without the field Jira does not take", async () => {
    safeFetch
      .mockResolvedValueOnce(refusal(400, { errorMessages: [], errors: { priority: "It is not on the appropriate screen." } }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    expect(await jira().edit("10001", { title: "New", priority: "low" })).toEqual({ priority: "It is not on the appropriate screen." });
    expect(requests()[1][2]).toEqual({ fields: { summary: "New" } });
  });

  it.each([400, 403, 404, 409, 422])("refused with a %i says why, and concerns that issue alone", async (code) => {
    safeFetch.mockResolvedValueOnce(refusal(code, { errorMessages: ["Issue is read only."], errors: { team: "is required" } }));

    await expect(jira().edit("10001", { title: "New" })).rejects.toThrow(new ItemRefusal("Jira refused: Issue is read only. team: is required"));
  });

  it.each([401, 429, 500])("refused with a %i stops everything", async (code) => {
    safeFetch.mockImplementation(async () => refusal(code, {}));

    for (const ask of [() => jira().edit("1", { title: "New" }), () => jira().move("1", ["3"]), () => jira().item("1")]) {
      await expect(ask()).rejects.toBeInstanceOf(ConnectorRefusal);
    }
  });

  it("knows a write that was refused from one nobody heard of again", async () => {
    const breaking = async (response: () => Response, ask: () => Promise<unknown>) => {
      safeFetch.mockImplementation(async (_url: string, init: RequestInit) =>
        init.method === "GET" ? answer({ transitions: [{ id: "1", to: { id: "3" } }] }) : response()
      );
      return ask().catch((err) => err instanceof Unconfirmed);
    };
    for (const ask of [() => jira().edit("1", { title: "New" }), () => jira().move("1", ["3"])]) {
      expect(await breaking(() => refusal(503, {}), ask)).toBe(true);
      expect(await breaking(() => refusal(429, {}), ask)).toBe(false);
      expect(await breaking(() => refusal(401, {}), ask)).toBe(false);
    }
  });

  const way = (id: string, to: string, over: object = {}) => ({ id, to: { id: to }, hasScreen: false, isAvailable: true, ...over });

  it("moves by a transition that is open and asks nothing, to the first status it can", async () => {
    safeFetch
      .mockResolvedValueOnce(answer({ transitions: [way("11", "2", { isAvailable: false }), way("12", "3", { hasScreen: true }), way("13", "3")] }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    expect(await jira().move("10001", ["2", "3"])).toBe("3");
    expect(requests()).toEqual([
      ["GET", "issue/10001/transitions", undefined],
      ["POST", "issue/10001/transitions", { transition: { id: "13" } }],
    ]);
  });

  it("tries the next status that fits when Jira refuses the first, and says why when it refuses all", async () => {
    const offered = () => answer({ transitions: [way("11", "2"), way("12", "3")] });
    const no = () => refusal(400, { errorMessages: ["A resolution is required."] });

    safeFetch.mockResolvedValueOnce(offered()).mockResolvedValueOnce(no()).mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await jira().move("1", ["2", "3"])).toBe("3");

    safeFetch.mockResolvedValueOnce(offered()).mockResolvedValueOnce(no()).mockResolvedValueOnce(no());
    await expect(jira().move("1", ["2", "3"])).rejects.toThrow("A resolution is required.");
  });

  it("stays where it is when no transition leads on", async () => {
    safeFetch.mockResolvedValueOnce(answer({ transitions: [way("11", "9")] }));

    expect(await jira().move("10001", ["2"])).toBeNull();
    expect(safeFetch).toHaveBeenCalledTimes(1);
  });

  const values = { title: "New", description: "Text", priority: "medium", dueDate: null };

  it("is made with the mark it is found by, without what Jira does not take", async () => {
    safeFetch.mockResolvedValueOnce(refusal(400, { errors: { duedate: "not on the screen" } })).mockResolvedValueOnce(answer({ id: 10009, key: "ABC-9" }, { status: 201 }));

    expect(await jira().create("Task", "t1", values)).toEqual({ id: "10009", key: "ABC-9", refused: { dueDate: "not on the screen" } });
    expect(requests()[1]).toEqual([
      "POST",
      "issue",
      {
        fields: { project: { key: "ABC" }, issuetype: { name: "Task" }, summary: "New", description: "Text", priority: { name: "Medium" } },
        properties: [{ key: "board-planner", value: { task: "t1" } }],
      },
    ]);
  });

  it("is known not to be made when Jira says so, and not known when it does not answer", async () => {
    const attempt = async (response: Response | Error) => {
      if (response instanceof Error) safeFetch.mockRejectedValueOnce(response);
      else safeFetch.mockResolvedValueOnce(response);
      return jira().create("Task", "t1", values).catch((err: unknown) => err);
    };

    expect(await attempt(refusal(400, { errors: { summary: "too long" } }))).toBeInstanceOf(ItemRefusal);
    expect(await attempt(refusal(400, { errors: { team: "is required" } }))).toBeInstanceOf(ItemRefusal);
    expect(await attempt(new Error("socket hang up"))).toBeInstanceOf(Unconfirmed);
    expect(await attempt(refusal(503, {}))).toBeInstanceOf(Unconfirmed);
    expect(await attempt(new Response("<html>", { status: 201 }))).toBeInstanceOf(Unconfirmed);
    expect(await attempt(refusal(429, {}))).not.toBeInstanceOf(Unconfirmed);
  });
});

it("offers the issue types a task can become, without subtasks", async () => {
  safeFetch.mockResolvedValueOnce(answer([{ name: "Story", statuses: [] }, { name: "Sub-task", subtask: true, statuses: [] }]));

  expect(await jiraTracker(ACCOUNT, "ABC").itemTypes()).toEqual(["Story"]);
});
