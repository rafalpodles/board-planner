import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const APP = join(process.cwd(), "src/app");
const files = readdirSync(APP, { recursive: true, encoding: "utf8" });
const pages = files.filter((file) => /(^|\/)page\.tsx$/.test(file));
const layoutsBelowTheRoot = files.filter((file) => /\/layout\.tsx$/.test(file));

const RENDERED_ON_THE_SERVER: Record<string, string> = {
  "page.tsx": "the platform's front page, which only a document load reaches",
  "preview-404/page.tsx": "a development-only page of fixed proposals",
};

const rendersInTheBrowser = (source: string) => /^\s*["']use client["']/.test(source);
const onlyRedirects = (source: string) =>
  /^import \{ redirect \} from "next\/navigation";\s*export default function \w+\(\) \{\s*redirect\("[^"]+"\);\s*\}\s*$/.test(source);

describe("the pages a link click may reuse for an hour (staleTimes in next.config.ts)", () => {
  it("finds them", () => {
    expect(pages.length).toBeGreaterThan(40);
    expect(layoutsBelowTheRoot.length).toBeGreaterThan(5);
    expect(pages).toEqual(expect.arrayContaining(Object.keys(RENDERED_ON_THE_SERVER)));
  });

  it.each(pages.filter((page) => !(page in RENDERED_ON_THE_SERVER)))("%s holds nothing the server read", (page) => {
    const source = readFileSync(join(APP, page), "utf8");
    expect(
      rendersInTheBrowser(source) || onlyRedirects(source),
      "A page rendered on the server is shown again from memory with the data it had. Read that data through the API instead."
    ).toBe(true);
  });

  it.each(layoutsBelowTheRoot)("%s is not rendered from something the server waited for", (layout) => {
    expect(readFileSync(join(APP, layout), "utf8")).not.toMatch(/export default async/);
  });
});
