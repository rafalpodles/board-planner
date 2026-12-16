import { describe, it, expect } from "vitest";
import { readdirSync } from "node:fs";
import { MIGRATIONS } from "./index";

const files = readdirSync(__dirname)
  .filter((file) => /^\d{4}-.+\.ts$/.test(file) && !file.endsWith(".test.ts"))
  .map((file) => file.replace(/\.ts$/, ""))
  .sort();

describe("the migrations registry", () => {
  it("lists every migration file once, in order, under the id its file is named for", () => {
    expect(MIGRATIONS.map((migration) => migration.id)).toEqual(files);
  });

  it("numbers migrations without gaps", () => {
    expect(files.map((file) => Number(file.slice(0, 4)))).toEqual(files.map((_, index) => index + 1));
  });
});
