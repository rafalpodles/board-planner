// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { activityReader } from "@/lib/task-activity";
import type { ApiBoardTask } from "@/types";
import { ActivityLine } from "./ActivityLine";

const columns = [
  { id: "c2", label: "Ready", color: "#111", role: "approved", order: 1 },
  { id: "c3", label: "Building", color: "#111", role: "active", order: 2 },
  { id: "c6", label: "On Hold", color: "#111", role: "blocked", order: 5 },
] as never;
const now = Date.now();
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const maya = { _id: "u1", username: "maya", fullName: "Maya Stone" };

function line(over: Record<string, unknown>) {
  const task = { _id: "t", status: "c3", assignee: maya, ...over } as unknown as ApiBoardTask;
  render(<ActivityLine task={task} activity={activityReader(columns)(task)!} columns={columns} />);
  const since = screen.queryByTestId("activity-since")?.textContent;
  const all = screen.getByTestId("activity-line").textContent!;
  return since ? `${all.slice(0, -since.length)} | ${since}` : all;
}

afterEach(cleanup);

describe("the line under a title in Now", () => {
  const run = { workerId: "w", workerName: "Maya's MacBook", phase: "agent", startedAt: ago(20), phaseAt: ago(1), asOf: ago(0) };
  const hold = { user: maya, client: "Claude Code", session: "4f2a", since: ago(70), quiet: false };

  it("names the machine and what it does, since the run started", () => {
    expect(line({ execution: run })).toBe("Worker: Maya's MacBook · agent | started 20m ago");
  });

  describe.each([-3, 3])("in a browser whose clock is %s hours off", (hours) => {
    const asOf = new Date(now + hours * 60 * 60_000).toISOString();
    const before = (minutes: number) => new Date(Date.parse(asOf) - minutes * 60_000).toISOString();

    it.each([
      ["a run", { execution: { ...run, asOf: undefined, quiet: false, startedAt: before(30), phaseAt: undefined } }, "started 30m ago"],
      ["a quiet run", { execution: { ...run, asOf: undefined, quiet: true, phaseAt: before(10) } }, "last heard 10m ago"],
      ["a session", { hold: { ...hold, since: before(40) } }, "took it 40m ago"],
      ["a quiet session", { hold: { ...hold, quiet: true, lastHeardAt: before(45) } }, "last heard 45m ago"],
      ["a person", { activeSince: before(50) }, "in this column for 50m"],
      ["a refused change", { waitingFor: { reason: "verdict", since: before(5) } }, "asked 5m ago"],
      ["a question", { waitingFor: { reason: "question", since: before(8) } }, "asked 8m ago"],
      ["a hand-over", { status: "c2", waitingFor: { reason: "handover", since: before(20) } }, "in this column for 20m"],
      ["a blocked task", { status: "c6", waitingFor: { reason: "blocked", since: before(25) } }, "for 25m"],
    ])("counts the time of %s by the server's", (_what, over, said) => {
      expect(line({ ...over, asOf })).toContain(`| ${said}`);
    });

    it("counts a run's by an older server's, which tells it in the run", () => {
      expect(line({ execution: { ...run, startedAt: before(30), phaseAt: before(1), asOf } })).toContain("| started 30m ago");
    });
  });

  it("says when a quiet run was last heard from, not when it started", () => {
    expect(line({ execution: { ...run, phaseAt: ago(12) } })).toBe("Worker: Quiet · Maya's MacBook · agent | last heard 12m ago");
  });

  it("names the person, client and session, since the session took the task", () => {
    expect(line({ hold })).toBe("Agent session: Maya ·Claude Code· 4f2a | took it 1h ago");
  });

  it("says when a quiet session was last heard from, and nothing when that is not served", () => {
    expect(line({ hold: { ...hold, quiet: true, lastHeardAt: ago(45) } })).toContain("last heard 45m ago");
    cleanup();
    line({ hold: { ...hold, quiet: true } });
    expect(screen.queryByTestId("activity-since")).toBeNull();
  });

  it("names a person and how long the task is in its column, without a time when none is known", () => {
    expect(line({ activeSince: ago(60 * 50) })).toBe("Maya Stone | in this column for 2d");
    expect(screen.queryByTitle(/history does not show/)).toBeNull();
    cleanup();
    expect(line({})).toBe("Maya Stone");
    expect(screen.getByTitle("The history does not show when this started").textContent).toBe("Maya Stone");
  });

  it("says what each waiting task waits for", () => {
    expect(line({ hold, waitingFor: { reason: "question", since: ago(5) } })).toBe("An agent needs an answer | asked 5m ago");
    cleanup();
    expect(line({ waitingFor: { reason: "plan", since: ago(5) } })).toBe("A plan waits for approval | written 5m ago");
    cleanup();
    expect(line({ waitingFor: { reason: "verdict", since: ago(5) } })).toBe("A refused change waits for an answer | asked 5m ago");
    cleanup();
    expect(line({ status: "c2", waitingFor: { reason: "handover", since: ago(180) } })).toBe("Maya Stone has not accepted it | in this column for 3h");
    cleanup();
    expect(line({ status: "c6", waitingFor: { reason: "blocked", since: ago(0) } })).toBe("Column: On Hold | for under a minute");
    cleanup();
    expect(line({ status: "c6" })).toBe("Column: On Hold");
  });
});
