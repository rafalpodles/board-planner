import { describe, it, expect } from "vitest";
import { asOnDisk } from "./disk-name.js";

// Each pair was compared on APFS itself (macOS 26): the first column names, the disk's answer
describe("asOnDisk", () => {
  it.each([
    ["Scripts", "scripts"],
    ["\u017Fcripts", "scripts"],
    [".hus\u212Ay", ".husky"],
    ["Docker\uFB01le", "Dockerfile"],
    ["work\uFB02ows", "workflows"],
    ["stra\u00DFe", "STRASSE"],
    ["\u1E9E", "ss"],
    ["\u00E9", "e\u0301"],
    ["\u1FB3\u0301", "\u1FB4"],
    ["\u00C9\u0131", "e\u0301\u0131"],
  ])("gives %s and %s one name", (one, other) => {
    expect(asOnDisk(one)).toBe(asOnDisk(other));
  });

  it.each([
    ["\uFF21b", "ab"],
    ["\u00B2", "2"],
    ["k\u0131sa", "kisa"],
    [".age\u200Cnts", ".agents"],
  ])("keeps %s and %s apart, as the disk does", (one, other) => {
    expect(asOnDisk(one)).not.toBe(asOnDisk(other));
  });
});
