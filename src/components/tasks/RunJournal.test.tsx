// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiRunJournal, ApiRunJournalEntry } from "@/types";
import { RunJournal } from "./RunJournal";

const get = vi.fn();
const api = { get };
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));

const RUN = "2027-01-02T10:00:00.000Z";
const NEXT_RUN = "2027-01-02T12:00:00.000Z";
const onReload = vi.fn();

const entry = (seq: number, over: Partial<ApiRunJournalEntry> = {}): ApiRunJournalEntry => ({
  seq, at: new Date(Date.parse(RUN) + seq * 1000).toISOString(), kind: "file", state: "read", path: `src/${seq}.ts`, ...over,
});
let server: ApiRunJournal;
const serve = (entries: ApiRunJournalEntry[], startedAt: string | null = RUN, runningSince: string | null = startedAt) => {
  server = { runningSince, startedAt, entries };
};
const asked = () => get.mock.calls.map(([url]) => String(url).split("?")[1]);

const journal = (over: Partial<Parameters<typeof RunJournal>[0]> = {}) => (
  <RunJournal projectId="p1" taskId="t1" runningSince={RUN} awaitsRun={false} onReload={onReload} {...over} />
);
const settle = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));
async function show(over = {}) {
  const view = render(journal(over));
  await settle();
  return view;
}
const click = async (name: string) => {
  fireEvent.click(screen.getByRole("button", { name }));
  await settle();
};
const lines = () => within(screen.getByRole("list", { name: /Run Journal/ })).getAllByRole("listitem").map((item) => item.querySelector("span")!.textContent);

beforeEach(() => {
  vi.useFakeTimers();
  onReload.mockReset();
  get.mockReset().mockImplementation(async (url: string) => {
    const query = new URLSearchParams(url.split("?")[1]);
    const after = Number(query.get("after") ?? 0);
    return { ...server, entries: query.has("latest") ? server.entries.slice(-1) : server.entries.filter(({ seq }) => seq > after) };
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("the run's journal on the task", () => {
  it("shows the newest entry of the run under way, and each later one within ten seconds", async () => {
    serve([entry(1), entry(2)]);
    await show();
    expect(screen.getByTestId("run-journal-latest").textContent).toContain("Read src/2.ts");

    serve([entry(1), entry(2), entry(3, { kind: "command", name: "npm", state: undefined, path: undefined })]);
    await settle(10_000);
    expect(screen.getByTestId("run-journal-latest").textContent).toContain("Started npm");
    expect(asked()).toEqual(["latest=1", "latest=1"]);

    await click("Show Journal");
    expect(lines()[0]).toBe("Started npm");
    expect(screen.getAllByText(/Started/)).toHaveLength(1);
    expect(screen.queryByTestId("run-journal-latest")).toBeNull();
  });

  it("lists every entry one click away, newest first, then asks only for what is new", async () => {
    serve([entry(1), entry(2)]);
    await show();
    await click("Show Journal");
    expect(screen.getByRole("button", { name: "Hide Journal" }).getAttribute("aria-expanded")).toBe("true");
    expect(lines()).toEqual(["Read src/2.ts", "Read src/1.ts"]);

    serve([entry(1), entry(2), entry(3)]);
    await settle(10_000);
    expect(lines()).toEqual(["Read src/3.ts", "Read src/2.ts", "Read src/1.ts"]);
    expect(asked().slice(1)).toEqual(["after=0", "after=2"]);

    await click("Hide Journal");
    expect(screen.queryByRole("list")).toBeNull();
  });

  it("says each thing in a few words", async () => {
    const said: [Partial<ApiRunJournalEntry>, string][] = [
      [{ kind: "step", state: "started", name: "Implement" }, "Implement started"],
      [{ kind: "step", state: "started", name: "Implement", repair: true }, "Implement repair started"],
      [{ kind: "step", state: "done", name: "Push" }, "Push finished"],
      [{ kind: "step", state: "asked", name: "Plan" }, "Plan waits for a person"],
      [{ kind: "step", state: "timed-out" }, "A step timed out"],
      [{ kind: "step", state: "unfinished", name: "Implement", repair: true }, "Implement repair could not finish"],
      [{ kind: "check", state: "started", name: "Builds" }, "Builds: started"],
      [{ kind: "check", state: "failed", name: "Tests pass" }, "Tests pass: failed"],
      [{ kind: "check", state: "passed", name: "Test written" }, "Test written: passed"],
      [{ kind: "check", state: "unfinished", name: "Reviewed", repository: "web" }, "Reviewed: could not finish · web"],
      [{ kind: "check", state: "failed" }, "A check failed"],
      [{ kind: "file", state: "written", path: "a b.ts", repository: "api" }, "Wrote a b.ts · api"],
      [{ kind: "file", state: "read", path: undefined, outside: true }, "Read a file outside the repository"],
      [{ kind: "file", state: "read", path: undefined }, "Read a file"],
      [{ kind: "command", state: undefined }, "Started a command"],
      [{ kind: "limit", state: undefined }, "Journal full. Files and commands are no longer listed."],
    ];
    serve(said.map(([over], index) => entry(index + 1, { ...(over.kind === "file" ? {} : { path: undefined }), ...over })));
    await show();
    await click("Show Journal");

    expect(lines()).toEqual(said.map(([, text]) => text).reverse());
  });

  it("shows nothing for a run that sends none, as an older worker's does, nor the run before it", async () => {
    serve([]);
    const { container } = await show();
    expect(container.textContent).toBe("");
    serve([entry(1)], "2026-12-01T10:00:00.000Z", RUN);
    await settle(10_000);
    expect(container.textContent).toBe("");
  });

  it("has the page read again once the run has ended, and another has begun", async () => {
    serve([entry(1)]);
    const { rerender } = await show();
    expect(onReload).not.toHaveBeenCalled();

    serve([entry(1), entry(2)], RUN, null);
    await settle(10_000);
    expect(onReload).toHaveBeenCalledOnce();

    onReload.mockClear();
    rerender(journal({ runningSince: null, lastRunJournal: RUN, awaitsRun: true }));
    await settle();
    expect(onReload).not.toHaveBeenCalled();
    serve([], NEXT_RUN);
    await settle(10_000);
    expect(onReload).toHaveBeenCalledOnce();
  });

  it("has the page read again when the run that ended leaves its first entries after the end, and once only", async () => {
    serve([], null, null);
    await show({ runningSince: null, awaitsRun: true });
    await settle(10_000);
    expect(onReload).not.toHaveBeenCalled();

    serve([entry(1)], RUN, null);
    await settle(30_000);
    expect(onReload).toHaveBeenCalledOnce();
  });

  it("starts over when the next run begins under an open list", async () => {
    serve([entry(1), entry(2)]);
    const { rerender } = await show();
    await click("Show Journal");
    serve([entry(1, { path: "next/1.ts" }), entry(2, { path: "next/2.ts" }), entry(3, { path: "next/3.ts" })], NEXT_RUN);
    rerender(journal({ runningSince: NEXT_RUN }));
    await settle();

    expect(lines()).toEqual(["Read next/3.ts", "Read next/2.ts", "Read next/1.ts"]);
  });

  it("keeps an ended run one click away and asks for nothing until then", async () => {
    serve([entry(1)], RUN, null);
    await show({ runningSince: null, lastRunJournal: RUN });
    await settle(60_000);
    expect(get).not.toHaveBeenCalled();
    expect(screen.queryByTestId("run-journal-latest")).toBeNull();

    await click("Show Journal");
    await settle(60_000);
    expect(lines()).toEqual(["Read src/1.ts"]);
    expect(asked()).toEqual(["after=0"]);
  });

  it("is no part of a task no machine has run or may take", async () => {
    const { container } = await show({ runningSince: null });
    await settle(60_000);
    expect(get).not.toHaveBeenCalled();
    expect(container.innerHTML).toBe("");
  });

  it("says when an opened journal could not be read, and takes it back once it could", async () => {
    serve([entry(1)]);
    await show();
    get.mockRejectedValueOnce(new Error("offline"));
    await click("Show Journal");
    expect(screen.getByRole("alert").textContent).toBe("The journal could not be loaded.");
    await settle(10_000);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(lines()).toEqual(["Read src/1.ts"]);
  });

  it("lets a slow earlier answer change nothing", async () => {
    serve([entry(1), entry(2)]);
    let late: (answer: ApiRunJournal) => void = () => {};
    get.mockImplementationOnce(() => new Promise((resolve) => (late = resolve)));
    render(journal());
    await settle();
    serve([entry(1), entry(2), entry(3)]);
    await settle(10_000);
    await act(async () => late({ runningSince: RUN, startedAt: RUN, entries: [entry(2)] }));

    expect(screen.getByTestId("run-journal-latest").textContent).toContain("src/3.ts");
  });
});
