import { describe, it, expect } from "vitest";
import { assigneeOptions } from "./assignee-display";
import type { ApiUserSummary } from "@/types";

const maya = { _id: "1", username: "maya", fullName: "Maya" } as ApiUserSummary;
const viewer = { _id: "2", username: "vera", fullName: "Vera", assignable: false } as ApiUserSummary;
const member = { _id: "3", username: "milo", fullName: "Milo", assignable: true } as ApiUserSummary;

describe("assigneeOptions (BP-1180)", () => {
  it("leaves out somebody whose role may not be given work", () => {
    expect(assigneeOptions([maya, viewer, member], null)).toEqual([maya, member]);
  });

  it("keeps them while they already hold the task, so the picker names them", () => {
    expect(assigneeOptions([maya, viewer, member], "vera")).toEqual([maya, viewer, member]);
  });
});
