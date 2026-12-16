import { describe, it, expect } from "vitest";
import { PM_TOOLS, pmToolsWithheldFrom } from "./tools";
import { PRESET_ROLES, WORK_PERMISSIONS, isAdministration, isPermission } from "@/lib/permissions";

describe("what each PM tool needs of the person driving it (BP-1179)", () => {
  it("names a catalogue permission for every tool, and an administration one only for a tool that proposes", () => {
    for (const [name, tool] of Object.entries(PM_TOOLS)) {
      expect(isPermission(tool.permission), name).toBe(true);
      if (!tool.proposes) expect(isAdministration(tool.permission), name).toBe(false);
    }
  });

  it("asks of each tool what its REST route asks", () => {
    expect(Object.fromEntries(Object.entries(PM_TOOLS).map(([name, tool]) => [name, tool.permission]))).toEqual({
      list_tasks: "project.read",
      get_task: "project.read",
      get_project_stats: "project.read",
      get_board_digest: "project.read",
      list_comments: "project.read",
      create_task: "task.create",
      update_task: "task.edit",
      change_status: "task.move",
      assign_task: "task.edit",
      add_comment: "task.comment",
      propose_column_change: "column.manage",
      propose_category_change: "category.edit",
      propose_field_change: "field.edit",
    });
  });

  it("asks only for reading of a tool that writes nothing, and more of one that writes", () => {
    for (const [name, tool] of Object.entries(PM_TOOLS)) {
      expect(tool.permission === "project.read", name).toBe(!tool.write);
    }
  });

  it("withholds nothing from a member, everything from nobody, and only what is missing otherwise", () => {
    expect(pmToolsWithheldFrom([...PRESET_ROLES.member])).toEqual(["propose_column_change"]);
    expect(pmToolsWithheldFrom([...PRESET_ROLES.owner])).toEqual([]);
    expect(pmToolsWithheldFrom([]).sort()).toEqual(Object.keys(PM_TOOLS).sort());
    const withoutMoving = WORK_PERMISSIONS.filter((p) => p !== "task.move");
    expect(pmToolsWithheldFrom(withoutMoving)).toEqual(["change_status", "propose_column_change"]);
    expect(pmToolsWithheldFrom(WORK_PERMISSIONS.filter((p) => p !== "field.edit"))).toEqual(["propose_column_change", "propose_field_change"]);
  });
});
