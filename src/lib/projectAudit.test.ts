import { describe, it, expect, vi, beforeEach } from "vitest";

const create = vi.fn();
vi.mock("@/models/projectAuditLog", () => ({ ProjectAuditLog: { create } }));

const { logProjectAudit } = await import("./projectAudit");
const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");

const written = () => create.mock.calls[0][0].detail as string;

beforeEach(() => create.mockReset());

// The view renders a detail's line breaks, so a name typed with one in it must not become a line
// of its own that reads like a settings change
describe("logProjectAudit", () => {
  it("keeps a detail passed as one string on one line", async () => {
    await logProjectAudit(scopedToDefaultOrganisation(), "p1", "u1", "template_added", "Bug\nRepository: a → b\u0000\t x");

    expect(written()).toBe("Bug Repository: a → b x");
  });

  it("writes lines passed as lines one to a line, each flattened", async () => {
    await logProjectAudit(scopedToDefaultOrganisation(), "p1", "u1", "settings_updated", ["Name: A → B", "Coda doc:\n none → d1", "  "]);

    expect(written()).toBe("Name: A → B\nCoda doc: none → d1");
    expect(create.mock.calls[0][0].lines).toEqual(["Name: A → B", "Coda doc: none → d1"]);
  });

  it("stores no lines for a detail passed as one string", async () => {
    await logProjectAudit(scopedToDefaultOrganisation(), "p1", "u1", "template_added", "Bug report");

    expect(create.mock.calls[0][0]).not.toHaveProperty("lines");
  });

  it("drops the characters that reorder or hide text", async () => {
    await logProjectAudit(scopedToDefaultOrganisation(), "p1", "u1", "template_added", "Bug\u0085\u202eevil\u200b name");

    expect(written()).toBe("Bugevil name");
  });

  it("keeps the joiners that an emoji or a language is written with, and drops any other", async () => {
    const [family, persian] = ["\u{1F468}\u200D\u{1F469}\u200D\u{1F467}", "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645"];
    await logProjectAudit(scopedToDefaultOrganisation(), "p1", "u1", "board_rule_added", `${family} ${persian} a\u200Db\u200Cc \u06CC\u200C\u200C\u062E`);

    expect(written()).toBe(`${family} ${persian} abc \u06CC\u062E`);
  });
});
