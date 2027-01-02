import { expect, it } from "vitest";
import { permissionForProjectField } from "./project-field-permissions";

it("asks for the columns permission for a column's rules, and for what the page says they were", () => {
  expect(["columnRules", "columnRulesBefore"].map(permissionForProjectField)).toEqual(["column.manage", "column.manage"]);
  expect(permissionForProjectField("name")).toBe("project.settings");
});
