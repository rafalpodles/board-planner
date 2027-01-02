import { describe, it, expect } from "vitest";
import { ApiCustomField, ApiProjectCategory, ApiBoardTask, DEFAULT_PROJECT_COLUMNS } from "@/types";
import {
  NONE_GROUP,
  UNFILED_GROUP,
  flattenGroups,
  groupByOptions,
  groupTasks,
  laneChangeFor,
  laneGroupBy,
  laneKeyOf,
  sanitizeGroupBy,
  valueKey,
} from "./task-grouping";
import { migratePersistedFilters } from "./board-filters-state";

function task(over: Partial<ApiBoardTask> & { taskNumber: number }): ApiBoardTask {
  return {
    _id: `t${over.taskNumber}`,
    title: `Task ${over.taskNumber}`,
    status: "todo",
    priority: "medium",
    category: "bug",
    assignee: null,
    order: 0,
    createdAt: "2026-08-01T00:00:00Z",
    updatedAt: "2026-08-01T00:00:00Z",
    ...over,
  } as ApiBoardTask;
}

const person = (username: string, fullName = username) =>
  ({ _id: `u-${username}`, username, fullName }) as ApiBoardTask["assignee"];

const numbers = (tasks: ApiBoardTask[]) => tasks.map((t) => t.taskNumber);
const keys = (groups: { key: string }[]) => groups.map((g) => g.key);

const sizeField = {
  _id: "f-size",
  name: "Size",
  fieldType: "dropdown",
  options: [
    { id: "l", value: "Large", color: "#f00", order: 1 },
    { id: "s", value: "Small", color: "#0f0", order: 0 },
  ],
  archived: false,
  filterable: true,
} as unknown as ApiCustomField;

const labelsField = {
  _id: "f-labels",
  name: "Labels",
  fieldType: "multiselect",
  options: [{ id: "a", value: "A", order: 0 }],
  archived: false,
} as unknown as ApiCustomField;

describe("groupTasks", () => {
  it("returns no groups when nothing is grouped on", () => {
    expect(groupTasks([task({ taskNumber: 1 })], "")).toEqual([]);
  });

  it("orders status groups by the board's columns and keeps the sorted order inside each", () => {
    const tasks = [
      task({ taskNumber: 1, status: "done" }),
      task({ taskNumber: 2, status: "todo" }),
      task({ taskNumber: 3, status: "done" }),
      task({ taskNumber: 4, status: "in_progress" }),
    ];
    const groups = groupTasks(tasks, "status", { columns: DEFAULT_PROJECT_COLUMNS });
    expect(keys(groups)).toEqual(["todo", "in_progress", "done"].map(valueKey));
    expect(numbers(groups[2].tasks)).toEqual([1, 3]);
  });

  it("puts a task on a deleted column in an unfiled group, last, instead of dropping it", () => {
    const tasks = [
      task({ taskNumber: 1, status: "gone" as ApiBoardTask["status"] }),
      task({ taskNumber: 2, status: "todo" }),
    ];
    const groups = groupTasks(tasks, "status", { columns: DEFAULT_PROJECT_COLUMNS });
    expect(keys(groups)).toEqual([valueKey("todo"), UNFILED_GROUP]);
    expect(groups[1].label).toBe("No column");
    expect(numbers(groups[1].tasks)).toEqual([1]);
  });

  it("orders priority from urgent to low and reads a missing priority as medium", () => {
    const tasks = [
      task({ taskNumber: 1, priority: "low" }),
      task({ taskNumber: 2, priority: undefined as unknown as ApiBoardTask["priority"] }),
      task({ taskNumber: 3, priority: "urgent" }),
    ];
    const groups = groupTasks(tasks, "priority");
    expect(keys(groups)).toEqual(["urgent", "medium", "low"].map(valueKey));
    expect(numbers(groups[1].tasks)).toEqual([2]);
  });

  it("sorts people by the name shown, not by username, and falls back to the username without one", () => {
    const tasks = [
      task({ taskNumber: 1, assignee: person("aaa", "Zoe Zimmer") }),
      task({ taskNumber: 2, assignee: person("zzz", "Amy Adams") }),
      task({ taskNumber: 3, assignee: person("mid", "") }),
    ];
    expect(groupTasks(tasks, "assignee").map((g) => g.label)).toEqual(["Amy Adams", "mid", "Zoe Zimmer"]);
  });

  it("puts a task with no category in a none group after the project's own and the ones it lost", () => {
    const categories = [{ _id: "1", name: "bug", color: "#222" }] as ApiProjectCategory[];
    const tasks = [
      task({ taskNumber: 1, category: "" }),
      task({ taskNumber: 2, category: "retired" }),
      task({ taskNumber: 3, category: "bug" }),
    ];
    const groups = groupTasks(tasks, "category", { categories });
    expect(groups.map((g) => g.label)).toEqual(["bug", "retired", "No category"]);
    expect(groups[2].key).toBe(NONE_GROUP);
  });

  it("groups by assignee alphabetically by name with the unassigned group last", () => {
    const tasks = [
      task({ taskNumber: 1 }),
      task({ taskNumber: 2, assignee: person("zed", "Zed Zimmer") }),
      task({ taskNumber: 3, assignee: person("amy", "Amy Adams") }),
      task({ taskNumber: 4, assignee: person("zed", "Zed Zimmer") }),
    ];
    const groups = groupTasks(tasks, "assignee");
    expect(groups.map((g) => g.label)).toEqual(["Amy Adams", "Zed Zimmer", "Unassigned"]);
    expect(groups[2].key).toBe(NONE_GROUP);
    expect(numbers(groups[1].tasks)).toEqual([2, 4]);
  });

  it("orders categories as the project does and puts one it no longer has after them", () => {
    const categories = [
      { _id: "1", name: "feature", color: "#111" },
      { _id: "2", name: "bug", color: "#222" },
    ] as ApiProjectCategory[];
    const tasks = [
      task({ taskNumber: 1, category: "retired" }),
      task({ taskNumber: 2, category: "bug" }),
      task({ taskNumber: 3, category: "feature" }),
    ];
    const groups = groupTasks(tasks, "category", { categories });
    expect(keys(groups)).toEqual(["feature", "bug", "retired"].map(valueKey));
    expect(groups[0].color).toBe("#111");
  });

  it("groups by a dropdown field in option order, with a none group for no value or a stale option", () => {
    const tasks = [
      task({ taskNumber: 1, customFieldValues: { "f-size": "l" } }),
      task({ taskNumber: 2 }),
      task({ taskNumber: 3, customFieldValues: { "f-size": "s" } }),
      task({ taskNumber: 4, customFieldValues: { "f-size": "deleted-option" } }),
    ];
    const groups = groupTasks(tasks, "field:f-size", { customFields: [sizeField] });
    expect(groups.map((g) => g.label)).toEqual(["Small", "Large", "No Size"]);
    expect(groups.slice(0, 2).map((g) => g.color)).toEqual(["#0f0", "#f00"]);
    expect(numbers(groups[2].tasks)).toEqual([2, 4]);
  });

  it("returns nothing for a field that is archived or not a dropdown", () => {
    const tasks = [task({ taskNumber: 1 })];
    expect(
      groupTasks(tasks, "field:f-size", { customFields: [{ ...sizeField, archived: true }] })
    ).toEqual([]);
    expect(groupTasks(tasks, "field:f-labels", { customFields: [labelsField] })).toEqual([]);
  });

  it("cannot confuse a category named like a sentinel with the none group", () => {
    const tasks = [
      task({ taskNumber: 1, category: NONE_GROUP }),
      task({ taskNumber: 2, category: "" }),
    ];
    const groups = groupTasks(tasks, "category");
    expect(groups).toHaveLength(2);
    expect(new Set(keys(groups)).size).toBe(2);
  });

  it("does not return empty groups", () => {
    const groups = groupTasks([task({ taskNumber: 1, status: "done" })], "status", {
      columns: DEFAULT_PROJECT_COLUMNS,
    });
    expect(keys(groups)).toEqual([valueKey("done")]);
  });

  it("flattens to the order the groups are drawn in, skipping collapsed ones", () => {
    const tasks = [
      task({ taskNumber: 1, status: "done" }),
      task({ taskNumber: 2, status: "todo" }),
      task({ taskNumber: 3, status: "done" }),
    ];
    const groups = groupTasks(tasks, "status", { columns: DEFAULT_PROJECT_COLUMNS });
    expect(numbers(flattenGroups(groups))).toEqual([2, 1, 3]);
    expect(numbers(flattenGroups(groups, new Set([valueKey("todo")])))).toEqual([1, 3]);
  });
});

describe("grouping by activity (BP-1247)", () => {
  const ctx = { columns: DEFAULT_PROJECT_COLUMNS };
  const working = task({ taskNumber: 1, status: "in_progress", assignee: person("maya") });
  const idle = task({ taskNumber: 2, status: "todo" });
  const waiting = task({ taskNumber: 3, status: "todo", waitingFor: { reason: "verdict" } });

  it("lists the three groups in order, each task in one of them, and the rest last", () => {
    const groups = groupTasks([idle, waiting, working], "activity", ctx);
    expect(groups.map((g) => [g.label, numbers(g.tasks)])).toEqual([
      ["Being Worked On", [1]],
      ["Waiting for a Person", [3]],
      ["Gone Quiet", []],
      ["No Activity", [2]],
    ]);
  });

  it("keeps an empty group, with a sentence that says so, and gives a full one none", () => {
    const [first, second] = groupTasks([working], "activity", { ...ctx, activity: "any" });
    expect(first).not.toHaveProperty("empty");
    expect(second.empty).toBe("Nothing waits for a person.");
    expect(groupTasks([], "activity", ctx)).toHaveLength(3);
  });

  it("does not say a group is empty while another filter may be hiding its tasks", () => {
    expect(groupTasks([], "activity", { ...ctx, narrowed: true }).map((g) => g.empty)).toEqual(Array(3).fill("Nothing here matches the filters."));
  });

  it("does not call the groups a filter leaves out empty", () => {
    expect(groupTasks([waiting], "activity", { ...ctx, activity: "waiting" }).map((g) => g.label)).toEqual(["Waiting for a Person"]);
  });

  it("lays out no lanes on the board", () => {
    expect(laneGroupBy("activity")).toBe("");
  });
});

describe("group by choices", () => {
  it("offers the built-ins and only live dropdown fields", () => {
    const options = groupByOptions([sizeField, labelsField, { ...sizeField, _id: "gone", archived: true }]);
    expect(options.map((o) => o.value)).toEqual([
      "",
      "assignee",
      "priority",
      "category",
      "status",
      "activity",
      "field:f-size",
    ]);
  });

  it("drops a stored choice that names an archived or unknown field, or is not a choice at all", () => {
    expect(sanitizeGroupBy("field:f-size", [sizeField])).toBe("field:f-size");
    expect(sanitizeGroupBy("field:f-size", [{ ...sizeField, archived: true }])).toBe("");
    expect(sanitizeGroupBy("field:nope", [sizeField])).toBe("");
    expect(sanitizeGroupBy("sprint", [sizeField])).toBe("");
    expect(sanitizeGroupBy(42, [sizeField])).toBe("");
  });

  it("is restored with the stored filters and dropped when its field has gone", () => {
    expect(migratePersistedFilters({ groupBy: "priority" }, "me", []).groupBy).toBe("priority");
    expect(migratePersistedFilters({ groupBy: "field:f-size" }, "me", [sizeField]).groupBy).toBe(
      "field:f-size"
    );
    expect(migratePersistedFilters({ groupBy: "field:f-size" }, "me", []).groupBy).toBe("");
    expect(migratePersistedFilters(null, "me", []).groupBy).toBe("");
  });
});

describe("rows for the board", () => {
  it("lays out only assignee, priority and category", () => {
    expect(laneGroupBy("assignee")).toBe("assignee");
    expect(laneGroupBy("priority")).toBe("priority");
    expect(laneGroupBy("category")).toBe("category");
    expect(laneGroupBy("status")).toBe("");
    expect(laneGroupBy("field:f-size")).toBe("");
    expect(laneGroupBy("")).toBe("");
  });

  it("names the row a task is in with the key groupTasks gives that row", () => {
    const tasks = [
      task({ taskNumber: 1, priority: "urgent", category: "bug", assignee: person("amy") }),
      task({ taskNumber: 2, priority: undefined as unknown as ApiBoardTask["priority"], category: "", assignee: null }),
      task({ taskNumber: 3, priority: "low", category: "retired", assignee: person("zed") }),
    ];
    for (const by of ["assignee", "priority", "category"] as const) {
      for (const group of groupTasks(tasks, by)) {
        for (const t of group.tasks) expect(laneKeyOf(by, t)).toBe(group.key);
      }
    }
  });

  it("says which field a drop sets, and that the none rows set nothing a task could not do without", () => {
    expect(laneChangeFor("priority", valueKey("urgent"))).toEqual({ field: "priority", value: "urgent" });
    expect(laneChangeFor("category", valueKey("doc"))).toEqual({ field: "category", value: "doc" });
    expect(laneChangeFor("assignee", valueKey("amy"))).toEqual({ field: "assignee", value: "amy" });
    expect(laneChangeFor("assignee", NONE_GROUP)).toEqual({ field: "assignee", value: null });
    expect(laneChangeFor("category", NONE_GROUP)).toBeNull();
    expect(laneChangeFor("priority", NONE_GROUP)).toBeNull();
  });

  it("will not set a priority the board does not know", () => {
    expect(laneChangeFor("priority", valueKey("someday"))).toBeNull();
    expect(laneChangeFor("priority", "plain")).toBeNull();
    expect(laneChangeFor("priority", valueKey("constructor"))).toBeNull();
    expect(laneChangeFor("category", "plain")).toBeNull();
  });
});
