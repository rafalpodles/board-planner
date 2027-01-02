import { describe, expect, it } from "vitest";
import { parseWaiting } from "./waiting.js";

describe("the tasks waiting for this machine's owner", () => {
  it("keeps the key and the title, whatever else the server sends", () => {
    expect(parseWaiting([{ key: "BP-7", title: "Store the invoices", text: "Which database?", runId: "r" }])).toEqual([{ key: "BP-7", title: "Store the invoices" }]);
  });

  it.each([[undefined], [null], ["BP-7"], [{ key: "BP-7" }]])("is an empty list for %j, which an older server sends", (value) => {
    expect(parseWaiting(value)).toEqual([]);
  });

  it.each([[null], ["BP-7"], [{ title: "no key" }], [{ key: "#7" }], [{ key: "../../x-1" }], [{ key: "BP-7/../.." }], [{ key: `${"A".repeat(50)}-1` }]])("leaves out %j", (entry) => {
    expect(parseWaiting([entry, { key: "BP-8", title: "kept" }])).toEqual([{ key: "BP-8", title: "kept" }]);
  });

  it("makes the title one plain line of a bounded length", () => {
    const [{ title }] = parseWaiting([{ key: "BP-7", title: `a\u001b\r\nb\u202ec\u200b\t d ${"x".repeat(5000)}` }]);
    expect(title).toMatch(/^a ?b ?c ?d x+$/);
    expect(title).toHaveLength(200);
  });

  it("never cuts a character in half", () => {
    const [{ title }] = parseWaiting([{ key: "BP-7", title: "\u{1F600}".repeat(300) }]);
    expect(title).toBe("\u{1F600}".repeat(200));
  });

  it("says nothing for a title that is not text, and keeps the row", () => {
    expect(parseWaiting([{ key: "BP-7", title: 5 }])).toEqual([{ key: "BP-7", title: "" }]);
  });

  it("is a bounded list", () => {
    expect(parseWaiting(Array.from({ length: 50 }, (_, at) => ({ key: `BP-${at}`, title: "t" })))).toHaveLength(20);
  });
});
