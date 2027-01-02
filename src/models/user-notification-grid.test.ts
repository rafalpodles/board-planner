import { describe, expect, it } from "vitest";
import { User } from "./user";

describe("a notification grid saved before a row existed (BP-1285)", () => {
  it("gains no answer for that row when the account is saved for another reason", () => {
    const row = { inApp: false, email: true, chat: false };
    const user = User.hydrate({ _id: "69a52e3b399b27d3cbb2c5a1", username: "anna", notifications: { defaults: { comment_added: row }, projects: [] } });
    user.fullName = "Anna Renamed";

    const grid = user.toObject().notifications!.defaults as unknown as Record<string, Record<string, unknown> | undefined>;
    expect(grid.comment_added).toMatchObject(row);
    expect(Object.values(grid.agent_asks ?? {})).toEqual([]);
  });
});
