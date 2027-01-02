import type { ApiCustomField, ApiSavedView } from "@/types";
import { hideableColumns } from "@/lib/list-columns";
import { ANY_ACTIVITY } from "@/lib/task-activity";

/** The views menu's own entry: a view like a saved one, kept by nobody. Few columns, so a phone has no sideways scroll */
export function nowView(customFields: ApiCustomField[] = []): ApiSavedView {
  return {
    _id: "now",
    name: "Now",
    shared: false,
    mine: false,
    canEdit: false,
    filters: { activity: ANY_ACTIVITY },
    search: "",
    sortField: "manual",
    sortDir: "asc",
    viewMode: "list",
    groupBy: "activity",
    sprintScope: "all",
    hiddenColumns: hideableColumns(customFields).map((column) => column.id).filter((id) => id !== "assignee"),
  };
}
