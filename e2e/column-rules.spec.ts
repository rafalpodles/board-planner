import { test, expect } from "@playwright/test";
import mongoose from "mongoose";
import bcrypt from "bcryptjs";
import { ADMIN_AUTH, MEMBER_AUTH, SAME_ORIGIN } from "./api";
import { McpSession } from "./mcp";
import {
  E2E_MONGODB_URI,
  HELD_TASK_ID,
  MEMBER_API_TOKEN,
  API_TOKEN,
  PROJECT_ID,
  PROJECT_KEY,
  TARGET_COLUMN,
  WORKER_CREDENTIAL,
  WORKER_ID,
  seed,
  storedTask,
  taskFactory,
} from "./seed";
import { signIn } from "./session";

/**
 * BP-1253: a done column says what a task needs before it may enter, and every way in is held to it.
 * The acceptance criteria rule, which asks GitHub nothing; the pull request rules run against a played
 * GitHub in src/lib/column-rules.integration.test.ts.
 */

const NUMBER = 311;
const KEY = `${PROJECT_KEY}-${NUMBER}`;
const PROJECT = `/api/projects/${PROJECT_ID}`;
const RULE = { column: "done", rule: "checklist", categories: ["user-story"] };
const OPEN = [{ text: "It works", done: true }, { text: "It is written down", done: false }];
const MISSING = "1 of its 2 acceptance criteria is not ticked";
let taskId: mongoose.Types.ObjectId;

async function inDatabase<T>(run: (db: mongoose.mongo.Db) => Promise<T>): Promise<T> {
  await mongoose.connect(E2E_MONGODB_URI);
  try {
    return await run(mongoose.connection.db! as never);
  } finally {
    await mongoose.disconnect();
  }
}

test.beforeEach(async ({ page }) => {
  await seed();
  const organisation = (await storedTask(1)).organisation;
  taskId = await inDatabase(async (db) => {
    const checklist = OPEN.map((item) => ({ _id: new mongoose.Types.ObjectId(), ...item }));
    const made = taskFactory(new Date())({ taskNumber: NUMBER, title: "Not finished yet", status: TARGET_COLUMN.id, checklist, organisation });
    await db.collection("projects").updateOne({ _id: PROJECT_ID as never }, { $max: { taskCounter: NUMBER } });
    return (await db.collection("tasks").insertOne(made)).insertedId as never;
  });
  await signIn(page);
  const set = await page.request.put(PROJECT, { headers: SAME_ORIGIN, data: { columnRules: [RULE] } });
  expect(set.status(), await set.text()).toBe(200);
});

test("a task with an open criterion enters the done column by no route, and its history says why", async ({ page, request }) => {
  const routes = [
    () => page.request.patch(`${PROJECT}/tasks/${taskId}/status`, { headers: SAME_ORIGIN, data: { status: "done" } }),
    () => page.request.put(`${PROJECT}/tasks/${taskId}`, { headers: SAME_ORIGIN, data: { status: "done", title: "Renamed on the way" } }),
    () => request.patch(`${PROJECT}/tasks/${taskId}/status`, { headers: MEMBER_AUTH, data: { status: "done" } }),
  ];
  for (const move of routes) {
    const answer = await move();
    expect(answer.status()).toBe(409);
    const body = await answer.json();
    expect(body).toMatchObject({ reason: "column_rules", ruleConflict: { column: { id: "done" }, missing: [{ rule: "checklist", reason: "unticked" }] } });
    expect(body.error).toBe(`${KEY} was not moved to ${body.ruleConflict.column.label}: ${MISSING}.`);
  }

  const agent = new McpSession(request, MEMBER_API_TOKEN);
  await agent.open();
  const told = await agent.callTool("change_task_status", { taskKey: KEY, status: "done" });
  expect(told.raw.result?.isError ?? false, told.text).toBe(true);
  expect(told.text).toContain(MISSING);

  expect(await storedTask(NUMBER)).toMatchObject({ status: TARGET_COLUMN.id, title: "Not finished yet" });
  const history = await (await page.request.get(`${PROJECT}/tasks/${taskId}/activity`)).json();
  const refusals = history.filter(({ action }: { action: string }) => action === "rule_refused");
  expect(refusals).toHaveLength(4);
  expect(refusals[0]).toMatchObject({ field: "checklist", oldValue: "done", newValue: MISSING });

  const created = await page.request.post(`${PROJECT}/tasks`, { headers: SAME_ORIGIN, data: { title: "Straight in", status: "done", category: "user-story", checklist: OPEN } });
  expect(created.status()).toBe(409);
  expect((await created.json()).reason).toBe("column_rules");

  const ticked = await page.request.put(`${PROJECT}/tasks/${taskId}`, { headers: SAME_ORIGIN, data: { status: "done", checklist: OPEN.map((item) => ({ ...item, done: true })) } });
  expect(ticked.status(), await ticked.text()).toBe(200);
  expect((await storedTask(NUMBER)).status).toBe("done");
});

test("only a person with the permission moves it anyway, and only with a reason", async ({ page, request }) => {
  const anyway = { status: "done", overrideReason: "Checked by hand" };
  expect((await request.patch(`${PROJECT}/tasks/${taskId}/status`, { headers: ADMIN_AUTH, data: anyway })).status()).toBe(403);
  expect((await page.request.patch(`${PROJECT}/tasks/${taskId}/status`, { headers: SAME_ORIGIN, data: { ...anyway, overrideReason: " " } })).status()).toBe(400);
  await signIn(page, "member");
  expect((await page.request.patch(`${PROJECT}/tasks/${taskId}/status`, { headers: SAME_ORIGIN, data: anyway })).status()).toBe(403);
  expect((await storedTask(NUMBER)).status).toBe(TARGET_COLUMN.id);

  await signIn(page, "owner");
  const moved = await page.request.patch(`${PROJECT}/tasks/${taskId}/status`, { headers: SAME_ORIGIN, data: anyway });
  expect(moved.status(), await moved.text()).toBe(200);
  const history = await (await page.request.get(`${PROJECT}/tasks/${taskId}/activity`)).json();
  expect(history).toContainEqual(
    expect.objectContaining({ action: "rule_overridden", oldValue: "Checked by hand", newValue: MISSING })
  );
});

test("a worker's finished task that falls short waits in review, answered with 200", async ({ request }) => {
  await inDatabase(async (db) => {
    const identity = new mongoose.Types.ObjectId();
    const { organisation } = (await db.collection("workers").findOne({ _id: WORKER_ID as never }))!;
    await db.collection("users").insertOne({
      _id: identity as never, organisation, username: "worker-column-rules", fullName: "rig", password: await bcrypt.hash("unused", 4), email: "", kind: "machine", role: "member", createdAt: new Date(),
    });
    await db.collection("workers").updateOne({ _id: WORKER_ID as never }, { $set: { identity } });
    await db.collection("tasks").updateOne({ _id: HELD_TASK_ID as never }, { $set: { checklist: [{ _id: new mongoose.Types.ObjectId(), ...OPEN[1] }] } });
  });
  const reported = await request.patch(`${PROJECT}/tasks/${HELD_TASK_ID}/status`, {
    headers: { ...SAME_ORIGIN, Authorization: `Bearer ${WORKER_CREDENTIAL}`, "x-worker-id": String(WORKER_ID) },
    data: { status: "done" },
  });
  expect(reported.status(), await reported.text()).toBe(200);
  const stored = await storedTask(1);
  // The seeded board's column for what a person has to look at
  expect(stored.status).toBe("needs_human_review");
  expect((stored.execution as { runId?: string }).runId ?? "").toBe("");
});

test("a machine may not take a rule off, and a save that does not mention the rules keeps them", async ({ page, request }) => {
  expect((await request.put(PROJECT, { headers: ADMIN_AUTH, data: { columnRules: [] } })).status()).toBe(403);
  expect((await request.put(PROJECT, { headers: ADMIN_AUTH, data: { repositoryUrl: "https://github.com/someone/else" } })).status()).toBe(403);
  expect((await page.request.put(PROJECT, { headers: SAME_ORIGIN, data: { description: "Saved by an older client" } })).status()).toBe(200);
  expect((await (await page.request.get(PROJECT)).json()).columnRules).toEqual([RULE]);
});

test("the owner starts a column from a ready set, sees whom it would stop, and the board holds to it (BP-1254)", async ({ page, browser }) => {
  expect((await page.request.put(PROJECT, { headers: SAME_ORIGIN, data: { columnRules: [] } })).status()).toBe(200);
  await signIn(page, "owner");
  await page.goto(`/projects/${PROJECT_KEY}/settings?section=board`);
  const done = page.getByRole("group", { name: "Rules of Done" });
  await expect(done.getByText("No Rules")).toBeVisible();

  const stale = await (await browser.newContext()).newPage();
  await signIn(stale);
  await stale.goto(`/projects/${PROJECT_KEY}/settings?section=board`);
  await expect(stale.getByRole("group", { name: "Rules of Done" }).getByText("No Rules")).toBeVisible();

  // The seeded board has no repository, so nothing about pull requests is offered
  await expect(done.getByRole("switch", { name: "CI Green for Done" })).toBeDisabled();
  await expect(done.getByRole("button", { name: /^Merged/ })).toHaveCount(0);
  await done.getByRole("button", { name: "Criteria Ticked" }).click();
  await expect(done.getByText(/tasks? in review would be stopped/)).toBeVisible();
  await expect(done.getByRole("listitem").filter({ hasText: "Acceptance criteria open" })).toContainText(KEY);
  expect((await (await page.request.get(PROJECT)).json()).columnRules).toEqual([]);

  await page.getByRole("button", { name: "Save Changes" }).click();
  await expect(page.getByText("Column rules saved")).toBeVisible();
  expect((await (await page.request.get(PROJECT)).json()).columnRules).toEqual([{ column: "done", rule: "checklist", categories: ["bug", "user-story"] }]);
  const move = await page.request.patch(`${PROJECT}/tasks/${taskId}/status`, { headers: SAME_ORIGIN, data: { status: "done" } });
  expect((await move.json()).reason).toBe("column_rules");
  await page.reload();
  await expect(done.getByRole("switch", { name: "Acceptance Criteria Ticked for Done" })).toBeChecked();

  await stale.getByRole("group", { name: "Rules of Done" }).getByRole("button", { name: "Criteria Ticked" }).click();
  await stale.getByRole("button", { name: "Save Changes" }).click();
  await expect(stale.getByText(/The column rules have changed meanwhile/)).toBeVisible();
  await stale.context().close();
});

test("a connection adds to a column's rules and previews them, and cannot take one off", async ({ request }) => {
  const agent = new McpSession(request, API_TOKEN);
  await agent.open();
  const bug = { project: PROJECT_KEY, column: "Done", rules: [{ rule: "checklist", categories: ["bug"] }] };
  const preview = await agent.callTool("add_column_rules", { ...bug, dryRun: true });
  expect(preview.parsed).toMatchObject({ dryRun: true, columns: [{ column: "done", reasons: [{ reason: "unticked", tasks: [KEY] }] }] });
  const added = await agent.callTool("add_column_rules", bug);
  expect(added.parsed, added.text).toEqual({ changed: true, column: "done", rules: [{ rule: "checklist", categories: ["user-story", "bug"] }] });
  const ci = await agent.callTool("add_column_rules", { ...bug, rules: [{ rule: "ci", categories: ["bug"] }] });
  expect(ci.text).toContain("needs a repository");
});
