import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectorRefusal } from "../sync";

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
  for await (const page of jiraTracker(ACCOUNT, "abc").changedSince(since, true)) pages.push(page);
  return pages;
}

beforeEach(() => {
  safeFetch.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("asking Jira what changed", () => {
  it("asks first for the unfinished issues and the lately finished ones, oldest change first", () => {
    expect(changedSinceJql("ABC", null, false)).toBe('project = "ABC" AND (statusCategory != Done OR updated >= "-30d") ORDER BY updated ASC');
  });

  it("then looks back, at finished issues too, to the last change it saw and five minutes more, in minutes rather than a date in some time zone", () => {
    const now = Date.parse("2027-01-01T12:00:00Z");

    const since = new Date("2027-01-01T11:30:30Z");

    expect(changedSinceJql("ABC", since, true, now)).toBe('project = "ABC" AND updated >= "-35m" ORDER BY updated ASC');
    expect(changedSinceJql("ABC", since, false, now)).toBe(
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
