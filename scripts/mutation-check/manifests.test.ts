import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseManifest, staleEdit } from "./lib";

const ROOT = path.resolve(__dirname, "../..");
const MANIFESTS = readdirSync(path.join(ROOT, "e2e/mutations")).filter((name) => name.endsWith(".json"));

// A refactor that moves the code a mutation targets leaves the mutation unable to apply, and the
// workflow only reports it as stale when somebody runs it (BP-1182: s03, s23 and s31 had all gone stale).
describe.each(MANIFESTS)("e2e/mutations/%s", (manifest) => {
  const mutations = parseManifest(readFileSync(path.join(ROOT, "e2e/mutations", manifest), "utf8"));

  it.each(mutations.map((m) => [m.id, m] as const))("%s still applies to its file", (_id, mutation) => {
    expect(staleEdit(readFileSync(path.join(ROOT, mutation.file), "utf8"), mutation.edits)).toBeNull();
  });

  it.each(mutations.map((m) => [m.id, m.spec] as const))("%s names a spec that exists", (_id, spec) => {
    expect(existsSync(path.join(ROOT, spec))).toBe(true);
  });
});

it("finds the manifests it checks", () => {
  expect(MANIFESTS).toEqual(expect.arrayContaining(["absence-sample.json", "guards.json", "manifest.json"]));
});
