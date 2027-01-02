import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { GROUPS, WEBKIT_SPECS } from "./groups";
import { DEV_SERVER_SPECS, IN_THE_PRODUCTION_JOB, PRODUCTION_SPECS, serverOf } from "./servers";

const specs: string[] = Object.values(GROUPS).flat();
const onDev: string[] = Object.values(DEV_SERVER_SPECS).flat();
const declared = [...onDev, ...PRODUCTION_SPECS];
const workflow = readFileSync(join(__dirname, "..", ".github", "workflows", "ci.yml"), "utf8");
const jobOf = (id: string) => workflow.match(new RegExp(`^  ${id}:\\n(?:(?: {4}.*)?\\n)*`, "m"))?.[0] ?? "";

describe("the server each end-to-end spec runs against", () => {
  it("is declared for every spec", () => {
    expect(specs.filter((spec) => !declared.includes(spec))).toEqual([]);
  });

  it("is declared once", () => {
    expect(declared.filter((spec, i) => declared.indexOf(spec) !== i)).toEqual([]);
  });

  it("is declared for no spec that does not exist", () => {
    expect(declared.filter((spec) => !specs.includes(spec))).toEqual([]);
  });

  it("is the declared one, and the dev server for a spec in neither list", () => {
    expect(PRODUCTION_SPECS.filter((spec) => serverOf(spec) !== "production")).toEqual([]);
    expect(onDev.filter((spec) => serverOf(spec) !== "dev")).toEqual([]);
    expect(serverOf("nobody-declared-this.spec.ts")).toBe("dev");
  });

  it("is a production build for the specs of the two jobs that only have one", () => {
    expect([...WEBKIT_SPECS, ...IN_THE_PRODUCTION_JOB].filter((spec) => serverOf(spec) !== "production")).toEqual([]);
  });

  it("leaves to the production job the specs it runs, and no other", () => {
    const command = jobOf("e2e_production_csp").match(/run: npx playwright test (.*)/)?.[1] ?? "";
    expect(command.split(" ").sort()).toEqual(IN_THE_PRODUCTION_JOB.map((spec) => `e2e/${spec}`).sort());
  });

  it("is the one its job starts", () => {
    expect(jobOf("e2e")).toContain("E2E_PROD: ${{ matrix.server == 'production' && '1' || '' }}\n");
  });
});

// A literal path would wait on a 404 instead of naming the reason (e2e/dev-only.ts)
it("no spec calls a route under /api/e2e/ except through e2eRoute", () => {
  const files = readdirSync(__dirname, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && f !== "dev-only.ts");
  const direct = files.flatMap((file) =>
    readFileSync(join(__dirname, file), "utf8")
      .split("\n")
      .filter((line) => /["'`}]\/api\/e2e\//.test(line.replace(/e2eRoute\("\/api\/e2e\//g, "")))
      .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
      .map((line) => `${file}: ${line.trim()}`)
  );
  expect(direct).toEqual([]);
});
