import { describe, expect, it } from "vitest";
import { DEFAULT_PROJECT_COLUMNS } from "@/types";
import type { AnyColumn } from "@/lib/columns";
import { statusMap } from "./statuses";
import type { StatusGroup, TrackerStatus } from "./tracker";

const column = (id: string, label: string, role: AnyColumn["role"], order: number): AnyColumn => ({ id, label, role, order, color: "#000" });
const BOARD = [
  column("ideas", "Ideas", "backlog", 0),
  column("ready", "Ready", "approved", 1),
  column("doing", "Doing", "active", 2),
  column("in_review", "In Review", "review", 3),
  column("qa", "QA", "review", 4),
  column("shipped", "Shipped", "done", 5),
];
const status = (id: string, name: string, group: StatusGroup): TrackerStatus => ({ id, name, group });
const TODO = status("1", "To Do", "todo");
const PROGRESS = status("2", "In Progress", "active");
const REVIEW = status("3", "In Review", "active");
const DONE = status("4", "Done", "done");
const ALL = [TODO, PROGRESS, REVIEW, DONE];

describe("where a status of the other tracker lands", () => {
  it("is the column of the same name, else the first column that means the same", () => {
    const map = statusMap(BOARD, ALL);

    expect(ALL.map(map.columnFor)).toEqual(["ideas", "doing", "in_review", "shipped"]);
  });

  it("is never a column machines take work from, unless somebody chose it", () => {
    const ready = status("9", "Ready", "todo");

    expect(statusMap(BOARD, [ready]).columnFor(ready)).toBe("ideas");
    expect(statusMap(BOARD, [ready], { "9": "ready" }).columnFor(ready)).toBe("ready");
  });

  it("is the chosen column before the one of the same name, and a choice whose column is gone counts for nothing", () => {
    expect(statusMap(BOARD, ALL, { "3": "qa" }).columnFor(REVIEW)).toBe("qa");
    expect(statusMap(BOARD, ALL, { "3": "deleted" }).columnFor(REVIEW)).toBe("in_review");
    expect(statusMap(BOARD, ALL, {}).columnFor(status("constructor", "Odd", "todo"))).toBe("ideas");
  });

  it("is nothing on a board with no column that fits", () => {
    expect(statusMap([column("only", "Only", "approved", 0)], ALL).columnFor(TODO)).toBeNull();
  });

  it("finds a column for each kind of status on the board every project starts with", () => {
    const map = statusMap(DEFAULT_PROJECT_COLUMNS, [TODO, PROGRESS, DONE]);
    const roleOf = (at: TrackerStatus) => DEFAULT_PROJECT_COLUMNS.find((c) => c.id === map.columnFor(at))?.role;

    expect([TODO, PROGRESS, DONE].map(roleOf)).toEqual(["backlog", "active", "done"]);
  });
});

describe("where a task moved here goes there", () => {
  const CANCELLED = status("5", "Cancelled", "done");
  const BLOCKED = status("6", "Blocked", "active");
  const UNKIND = [BLOCKED, CANCELLED, TODO, PROGRESS, DONE];
  const names = (map: ReturnType<typeof statusMap>, id: string) => map.targetsFor(id).map((target) => UNKIND.find((one) => one.id === target)?.name);

  it("is the status of the same name, and never another that only lands in the column", () => {
    const map = statusMap(DEFAULT_PROJECT_COLUMNS, UNKIND);

    expect(names(map, "done")).toEqual(["Done"]);
    expect(names(map, "in_progress")).toEqual(["In Progress"]);
    expect(map.statusesFor("done")).toEqual(["5", "4"]);
    expect(statusMap(BOARD, [DONE, status("7", "Shipped", "done")]).targetsFor("shipped")).toEqual(["7"]);
  });

  it("is the one chosen for the column when none has its name, else the usual one", () => {
    expect(names(statusMap(BOARD, UNKIND), "shipped")).toEqual(["Done"]);
    expect(names(statusMap(BOARD, UNKIND, { "5": "shipped" }), "shipped")).toEqual(["Cancelled"]);
    expect(names(statusMap(BOARD, UNKIND), "qa")).toEqual(["In Progress"]);
  });

  it("is any that fits when there is no better one, and none for a column that is gone", () => {
    expect(names(statusMap(BOARD, [BLOCKED, CANCELLED]), "shipped")).toEqual(["Cancelled"]);
    expect(names(statusMap(BOARD, UNKIND), "deleted")).toEqual([]);
  });
});

describe("whether a column already says what a status says", () => {
  const map = statusMap(BOARD, ALL);

  it("does for any column of the same kind that no status has for its own", () => {
    expect(map.agrees(TODO, "ready")).toBe(true);
    expect(map.agrees(PROGRESS, "qa")).toBe(true);
  });

  it("does not when the column, or the status, has one of its own", () => {
    expect(map.agrees(PROGRESS, "in_review")).toBe(false);
    expect(map.agrees(REVIEW, "qa")).toBe(false);
  });

  it("does not across kinds", () => {
    expect(map.agrees(DONE, "doing")).toBe(false);
    expect(map.agrees(DONE, "gone")).toBe(false);
  });
});
