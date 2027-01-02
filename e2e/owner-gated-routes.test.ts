import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { recipeKeys, recipeProblems } from "./owner-gate-recipes";
import {
  inlineOwnerChecks,
  ownerGatedMethods,
  scanInlineOwnerChecks,
  scanOwnerGatedRoutes,
  withoutComments,
} from "./owner-gated-routes";

describe("the owner-gated route scan", () => {
  it("finds the routes, including the one BP-563 already drove", () => {
    const keys = scanOwnerGatedRoutes().map((r) => r.key);
    expect(keys.length).toBeGreaterThanOrEqual(20);
    expect(keys).toContain("GET /api/projects/[projectId]/members");
    expect(keys).toContain("DELETE /api/projects/[projectId]/custom-fields/[fieldId]");
  });

  it("reads every method a file exports through the gate, and nothing it does not", () => {
    const source = [
      'import { withProjectPermission } from "@/lib/middleware";',
      "export const GET = withProjectPermission('project.read', async () => ok);",
      "export const PUT = withProjectPermission('member.manage', async () => ok);",
      "export const DELETE = withProjectPermission('member.manage', async () => ok);",
    ].join("\n");
    expect(ownerGatedMethods(source).methods).toEqual(["PUT", "DELETE"]);
  });

  it("gates on an owner's permission only", () => {
    const source = [
      'export const GET = withProjectPermission("task.create", async () => ok);',
      'export const PUT = withProjectPermission("column.manage", async () => ok);',
      'export const POST = withProjectAccessOrWorker("task.move", async () => ok, { reach: "board" });',
    ].join("\n");
    expect(ownerGatedMethods(source)).toEqual({ methods: ["PUT"], unread: 0 });
  });

  // A machine credential passes that wrapper without the permission being asked
  it("refuses an owner's permission behind the wrapper a machine also passes", () => {
    expect(ownerGatedMethods('export const PUT = withProjectAccessOrWorker("column.manage", async () => ok);')).toEqual({
      methods: [],
      unread: 1,
    });
  });

  it("refuses a permission the catalogue does not hold, or one passed as a variable", () => {
    expect(ownerGatedMethods('export const GET = withProjectPermission("admin", async () => ok);').unread).toBe(1);
    expect(ownerGatedMethods("export const GET = withProjectPermission(PERMISSION, async () => ok);").unread).toBe(1);
  });

  it("counts only the wrapper itself, not one whose name merely starts the same", () => {
    const source = "export const GET = withProjectPermissionAndWorker('member.manage', async () => ok);";
    expect(ownerGatedMethods(source)).toEqual({ methods: [], unread: 0 });
  });

  it("refuses the wrapper imported under another name", () => {
    const source = [
      'import { withProjectPermission as ownerOnly } from "@/lib/middleware";',
      "export const GET = ownerOnly('member.manage', async () => ok);",
    ].join("\n");
    expect(ownerGatedMethods(source).unread).toBe(1);
  });

  it("refuses a shape it cannot read rather than skipping it", () => {
    expect(ownerGatedMethods("export const GET = withAuth(withProjectPermission('member.manage', handler));").unread).toBe(1);
    expect(
      ownerGatedMethods("const handler = withProjectPermission('member.manage', fn);\nexport { handler as POST };").unread
    ).toBe(1);
  });
});

describe("the inline owner-check scan", () => {
  const methodsOf = (source: string) => inlineOwnerChecks(source).sites.map((s) => s.method);

  it("finds the routes BP-748 named, with both methods behind the agent helper", () => {
    const keys = scanInlineOwnerChecks().map((c) => c.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        "PUT /api/projects/[projectId]/agent",
        "PATCH /api/projects/[projectId]/custom-fields/[fieldId]",
        "POST /api/agents",
        "PUT /api/agents/[agentId]",
        "DELETE /api/agents/[agentId]",
      ])
    );
  });

  it("attributes a check to the exported method it sits in, and skips the access checks", () => {
    const source = [
      "export const GET = withProjectPermission('project.read', async (_r, { user }) => {",
      '  if (!(await check(user, projectId, "project.read"))) return no;',
      "});",
      "export const PUT = withProjectPermission('project.read', async (_r, { user }) => {",
      '  if (!(await check(user, String(project._id), "project.settings"))) return no;',
      "});",
      "export async function POST(request: Request) {",
      "  const ids = await projectIdsPermitting(user, projects.map((p) => String(p._id)), 'worker.manage');",
      "}",
    ].join("\n");
    expect(inlineOwnerChecks(source)).toEqual({
      sites: [
        { method: "PUT", line: 5 },
        { method: "POST", line: 8 },
      ],
      unread: [],
    });
  });

  it("counts a batched check only when it names an owner's permission, and every permission listing", () => {
    const source = [
      "export const GET = withAuth(async () => {",
      '  const readable = await projectIdsPermitting(user, ids, "project.read");',
      "});",
      "export const PUT = withAuth(async () => {",
      '  const owned = await projectIdsPermitting(user, ids, "member.manage");',
      "});",
      "export const POST = withAuth(async () => {",
      "  const held = await permissionsIn(user, projectId);",
      "});",
      "export const PATCH = withAuth(async () => {",
      "  const each = await permissionsInEach(db, user, ids);",
      "});",
    ].join("\n");
    expect(inlineOwnerChecks(source)).toEqual({
      sites: [
        { method: "PUT", line: 5 },
        { method: "POST", line: 8 },
        { method: "PATCH", line: 11 },
      ],
      unread: [],
    });
  });

  it("refuses a batched check whose permission it cannot read", () => {
    expect(inlineOwnerChecks("export const GET = withAuth(async () => projectIdsPermitting(user, ids, need));").unread).toEqual([
      expect.stringMatching(/projectIdsPermitting\(\) with a permission this scan cannot read \(need\)/),
    ]);
  });

  it("reads a need split across lines, with a trailing comma", () => {
    const source = [
      "export const POST = withAuth(async () => {",
      "  const may = await check(",
      "    user,",
      "    projectId,",
      '    "project.settings",',
      "  );",
      "});",
    ].join("\n");
    expect(methodsOf(source)).toEqual(["POST"]);
  });

  it("follows a module-level helper to every exported method that calls it", () => {
    const source = [
      "async function mayEdit(user, agent) {",
      '  return check(user, String(agent.project), "project.settings");',
      "}",
      "export const PUT = withAuth(async () => { if (!(await mayEdit(user, agent))) return no; });",
      "export const GET = withAuth(async () => ok);",
      "export const DELETE = withAuth(async () => { if (!(await mayEdit(user, agent))) return no; });",
    ].join("\n");
    expect(methodsOf(source)).toEqual(["PUT", "DELETE"]);
  });

  it("refuses a helper no exported method calls, rather than dropping the check", () => {
    const source = [
      "export const GET = withAuth(async () => ok);",
      'const mayAdmin = (user) => check(user, projectId, "project.settings");',
      "export { mayAdmin };",
    ].join("\n");
    expect(inlineOwnerChecks(source)).toMatchObject({ sites: [], unread: [expect.stringMatching(/mayAdmin/)] });
  });

  it("refuses a need it cannot read, and a grant check under another name", () => {
    expect(inlineOwnerChecks("export const GET = withAuth(async () => check(user, id, need));").unread).toEqual([
      expect.stringMatching(/cannot read \(need\)/),
    ]);
    expect(inlineOwnerChecks('import { check as can } from "@/lib/grants";').unread).toHaveLength(1);
  });

  it("reads a task gate as a check of the board-wide permission it stands for (BP-1184)", () => {
    const source = [
      'export const DELETE = withTaskPermission("delete", async () => new Response());',
      'export const PUT = withTaskPermission("edit", async () => new Response());',
    ].join("\n");
    expect(inlineOwnerChecks(source)).toEqual({ sites: [{ method: "DELETE", line: 1 }], unread: [] });
    expect(inlineOwnerChecks("export const PUT = withTaskPermission(action, async () => new Response());").unread).toEqual([
      expect.stringMatching(/withTaskPermission\(\) with an action this scan cannot read \(action\)/),
    ]);
  });

  it("does not count a method call, or a name that merely ends the same", () => {
    const source = [
      'export const GET = withAuth(async () => { await limiter.check(user, id, "project.settings"); });',
      'export const PUT = withAuth(async () => { await spotcheck(user, id, "project.settings"); });',
    ].join("\n");
    expect(inlineOwnerChecks(source)).toEqual({ sites: [], unread: [] });
  });

  it("does not count a check that is commented out, whichever way", () => {
    const source = [
      "export const PUT = withProjectPermission('project.read', async () => {",
      '  // if (!(await check(user, projectId, "project.settings"))) return no;',
      '  /* const may = await check(user, projectId, "project.settings"); */',
      "  /**",
      '   * projectIdsPermitting(user, ids, "worker.manage") was here',
      "   */",
      "  return ok;",
      "});",
    ].join("\n");
    expect(inlineOwnerChecks(source)).toEqual({ sites: [], unread: [] });
  });

  it("still counts a check that follows something shaped like a comment inside a string", () => {
    const source = [
      "export const GET = withAuth(async () => {",
      '  const url = "https://example.com/*";',
      "  const note = `see ${base}//docs and /* this */`;",
      '  const may = await check(user, projectId, "project.settings");',
      "});",
    ].join("\n");
    expect(inlineOwnerChecks(source).sites).toEqual([{ method: "GET", line: 4 }]);
  });

  it("blanks comments without moving anything", () => {
    const source = 'a // b\n/* c\nd */ e "//f" `/*${g /* h */}*/`';
    const stripped = withoutComments(source);
    expect(stripped).toHaveLength(source.length);
    expect(stripped.split("\n").length).toBe(source.split("\n").length);
    expect(stripped).toBe('a     \n    \n     e "//f" `/*${g        }*/`');
  });

  describe("stays loud where a check could otherwise vanish", () => {
    const unreadOf = (lines: string[]) => inlineOwnerChecks(lines.join("\n")).unread;

    it("reads past a regular expression holding a comment opener", () => {
      const source = [
        "export const PUT = withProjectPermission('project.read', async () => {",
        '  const trimmed = raw.replace(/\\/*$/, "").replace(/^[a-z]+:\\/\\//i, "");',
        '  if (!(await check(user, projectId, "project.settings"))) return no;',
        "  return ok; // */",
        "});",
      ].join("\n");
      expect(inlineOwnerChecks(source)).toEqual({ sites: [{ method: "PUT", line: 3 }], unread: [] });
    });

    it("refuses a check the comment reader hid behind a literal it misjudged", () => {
      const unread = unreadOf([
        "export const PUT = withProjectPermission('project.read', async () => {",
        "  if (x) {}",
        '  /\\/*$/.test(raw);',
        '  if (!(await check(user, projectId, "project.settings"))) return no;',
        "  return ok; // */",
        "});",
      ]);
      expect(unread).toEqual([expect.stringMatching(/^line 4: an owner check the comment reader blanked/)]);
    });

    it("refuses a helper reached through another helper", () => {
      const source = [
        "async function mayEdit(user, agent) {",
        '  return check(user, String(agent.project), "project.settings");',
        "}",
        "async function mayDelete(user, agent) {",
        "  return !agent.builtIn && (await mayEdit(user, agent));",
        "}",
        "export const PUT = withAuth(async () => { if (!(await mayEdit(user, agent))) return no; });",
        "export const DELETE = withAuth(async () => { if (!(await mayDelete(user, agent))) return no; });",
      ].join("\n");
      expect(inlineOwnerChecks(source)).toEqual({
        sites: [{ method: "PUT", line: 2 }],
        unread: [expect.stringMatching(/^line 5: mayEdit, which holds the owner check at line 2, is used other than as a direct call/)],
      });
    });

    it("refuses a helper passed by reference or assigned", () => {
      const helper = ['const mayAdmin = (id) => check(user, id, "project.settings");'];
      expect(
        unreadOf([...helper, "export const GET = withAuth(async () => { const ok = await Promise.all(ids.map(mayAdmin)); });"])
      ).toEqual([expect.stringMatching(/^line 2: mayAdmin, which holds/), expect.stringMatching(/no exported method calls/)]);
      expect(
        unreadOf([...helper, "const can = mayAdmin;", "export const GET = withAuth(async () => { await can(id); });"])
      ).toEqual([expect.stringMatching(/^line 2: mayAdmin, which holds/), expect.stringMatching(/no exported method calls/)]);
    });

    it("does not take a helper's name inside a string for a call", () => {
      const unread = unreadOf([
        'const mayAdmin = (id) => check(user, id, "project.settings");',
        'export const GET = withAuth(async () => { log("mayAdmin(id) was not called"); });',
      ]);
      expect(unread).toEqual([expect.stringMatching(/mayAdmin, which no exported method calls directly/)]);
    });

    it("refuses the grants module reached any way but a named import", () => {
      expect(
        unreadOf([
          'import * as grants from "@/lib/grants";',
          'export const GET = withAuth(async () => { await grants.check(user, id, "project.settings"); });',
        ])
      ).toEqual([expect.stringMatching(/^line 1: reaches the grants module as `import \* as grants/)]);
      expect(
        unreadOf([
          "export const GET = withAuth(async () => {",
          '  const { check: can } = await import("@/lib/grants");',
          '  await can(user, id, "project.settings");',
          "});",
        ])
      ).toEqual([expect.stringMatching(/^line 2: reaches the grants module/)]);
      expect(unreadOf(['const grants = require("../../../lib/grants.ts");'])).toEqual([
        expect.stringMatching(/^line 1: reaches the grants module/),
      ]);
    });

    it("refuses an imported grant check that is aliased or passed on rather than called", () => {
      const imported = 'import { accessibleProjectIds, check } from "@/lib/grants";';
      expect(unreadOf([imported, "const can = check;"])).toEqual([
        expect.stringMatching(/^line 2: check used other than as a direct call/),
      ]);
      expect(
        unreadOf([imported, 'export const GET = withAuth(async () => ids.map((id) => [check][0](user, id, "project.settings")));'])
      ).toEqual([expect.stringMatching(/^line 2: check used other than as a direct call/)]);
      expect(
        unreadOf([imported, 'export const GET = withAuth(async () => { await check(user, id, "project.settings"); });'])
      ).toEqual([]);
    });
  });
});


describe("a request recipe for every owner gate (BP-1306)", () => {
  const ADD = "project-owner-gate.spec.ts sends one request per owner gate";

  it("is in the spec for every gated route, and for no other", () => {
    expect(recipeProblems(scanOwnerGatedRoutes(), recipeKeys("RECIPES"), "RECIPES"), ADD).toEqual([]);
  });

  it("is in the spec for every inline owner check, and for no other", () => {
    expect(recipeProblems(scanInlineOwnerChecks(), recipeKeys("INLINE_RECIPES"), "INLINE_RECIPES"), ADD).toEqual([]);
  });

  it("names a new route of either kind, and a recipe whose route is gone", () => {
    const root = mkdtempSync(join(tmpdir(), "owner-gate-"));
    try {
      mkdirSync(join(root, "gated"));
      mkdirSync(join(root, "inline"));
      writeFileSync(join(root, "gated", "route.ts"), 'export const PUT = withProjectPermission("column.manage", async () => ok);');
      writeFileSync(
        join(root, "inline", "route.ts"),
        'import { check } from "@/lib/grants";\nexport const GET = withAuth(async () => { await check(user, id, "project.settings"); });'
      );
      expect(recipeProblems(scanOwnerGatedRoutes(root), ["GET /api/gone"], "RECIPES")).toEqual([
        "PUT /api/gated has no recipe: add one to RECIPES",
        "GET /api/gone is no longer owner-gated: take it out of RECIPES",
      ]);
      expect(recipeProblems(scanInlineOwnerChecks(root), [], "INLINE_RECIPES")).toEqual([
        "GET /api/inline (line 2) has no recipe: add one to INLINE_RECIPES",
      ]);
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  it("reads every entry of a list, and refuses one it cannot read", () => {
    const spec = 'const R: Record<string, X> = { "GET /a": { send: { "GET /no": 1 } }, "GET /b #2": probe };';
    expect(recipeKeys("R", spec)).toEqual(["GET /a", "GET /b #2"]);
    expect(() => recipeKeys("R", 'const R = { ...others };')).toThrow(/does not read: \.\.\.others/);
    expect(() => recipeKeys("OTHER", spec)).toThrow(/OTHER is not an object literal/);
  });
});
