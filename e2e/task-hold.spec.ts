import { test, expect, type APIRequestContext } from "@playwright/test";
import mongoose from "mongoose";
import { ADMIN_AUTH, MEMBER_AUTH, SAME_ORIGIN } from "./api";
import { McpSession, type ToolCall } from "./mcp";
import {
  ADMIN_USERNAME,
  API_TOKEN,
  E2E_MONGODB_URI,
  MEMBER_API_TOKEN,
  MEMBER_FULL_NAME,
  MEMBER_ID,
  PROJECT_ID,
  PROJECT_KEY,
  SOURCE_COLUMN,
  SPARE_COLUMN,
  TARGET_COLUMN,
  seed,
  storedTask,
  storedUpdatedAt,
  taskFactory,
} from "./seed";
import { signIn } from "./session";

/**
 * BP-1246: an agent session takes a task and no other session, machine or person's agent can start,
 * move or remove it until the session gives it back, moves it on or is silent for two hours.
 */

const NUMBER = 301;
const KEY = `${PROJECT_KEY}-${NUMBER}`;
const HOURS = 60 * 60 * 1000;
let taskId: mongoose.Types.ObjectId;

const tasks = async <T>(run: (collection: mongoose.mongo.Collection) => Promise<T>): Promise<T> => {
  await mongoose.connect(E2E_MONGODB_URI);
  try {
    return await run(mongoose.connection.db!.collection("tasks") as never);
  } finally {
    await mongoose.disconnect();
  }
};

test.beforeEach(async () => {
  await seed();
  const organisation = (await storedTask(1)).organisation;
  taskId = await tasks(async (collection) => {
    const made = taskFactory(new Date())({ taskNumber: NUMBER, title: "Wanted by two agents", status: SPARE_COLUMN.id, assignee: MEMBER_ID, assignedBy: MEMBER_ID, organisation });
    return (await collection.insertOne(made)).insertedId as never;
  });
});

const silentFor = (ms: number) => tasks((c) => c.updateOne({ _id: taskId }, { $set: { "hold.renewedAt": new Date(Date.now() - ms) } }));
const stored = () => tasks((c) => c.findOne({ _id: taskId }));

async function agent(request: APIRequestContext, token = API_TOKEN) {
  const session = new McpSession(request, token);
  await session.open();
  return session;
}

const accepted = (call: ToolCall) => expect(call.raw.result?.isError ?? false, call.text).toBe(false);
const refused = (call: ToolCall) => expect(call.raw.result?.isError ?? false, call.text).toBe(true);

test("of two sessions of one connection that take a task at once, one gets it and the other is told who has it", async ({ request }) => {
  const [one, two] = [await agent(request), await agent(request)];
  const calls = await Promise.all([one, two].map((session) => session.callTool("take_task", { taskKey: KEY })));

  const won = calls.filter((call) => !call.raw.result?.isError);
  expect(won, calls.map((c) => c.text).join("\n")).toHaveLength(1);
  expect(won[0].parsed).toMatchObject({ taken: true, key: KEY, status: SOURCE_COLUMN.id, hold: { client: "an API token" } });
  const lost = calls.find((call) => call.raw.result?.isError)!;
  expect(lost.text).toMatch(new RegExp(`${KEY} is held by .* through an API token since \\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z \\(UTC\\)`));
  expect(lost.text).toContain("stop working on it, and if you were asked for this one, say so; if you were picking, take another.");

  const secrets = (await stored())!.hold as { sessionHash: string; credentialHash: string };
  const answers = [
    ...calls.map((c) => c.text),
    (await one.callTool("get_task", { taskKey: KEY })).text,
    await (await request.get(`/api/projects/${PROJECT_ID}/tasks/${taskId}`, { headers: ADMIN_AUTH })).text(),
    await (await request.get(`/api/projects/${PROJECT_ID}/tasks`, { headers: ADMIN_AUTH })).text(),
    await (await request.get(`/api/projects/${PROJECT_ID}/tasks?view=board`, { headers: ADMIN_AUTH })).text(),
  ].join("\n");
  for (const secret of [secrets.sessionHash, secrets.credentialHash]) {
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(answers).not.toContain(secret);
  }
  expect(answers).not.toContain("sessionHash");
});

test("a held task refuses every other agent, takes comments, and its session is told when it lost it", async ({ request }) => {
  const [holder, other] = [await agent(request), await agent(request, MEMBER_API_TOKEN)];
  accepted(await holder.callTool("take_task", { taskKey: KEY }));

  expect((await holder.callTool("take_task", { taskKey: KEY })).parsed).toMatchObject({ taken: true, alreadyHeld: true });

  for (const [tool, args] of [
    ["take_task", {}],
    ["release_task", {}],
    ["change_task_status", { status: TARGET_COLUMN.id }],
    ["change_task_status", { status: SOURCE_COLUMN.id }],
    ["update_task", { assignee: "member" }],
    ["archive_task", {}],
  ] as const) {
    const call = await other.callTool(tool, { taskKey: KEY, ...args });
    refused(call);
    expect(call.text, tool).toContain(`${KEY} is held by`);
  }
  expect((await stored())!.status).toBe(SOURCE_COLUMN.id);
  accepted(await other.callTool("add_comment", { taskKey: KEY, body: "Said while it is held" }));

  await silentFor(1.5 * HOURS);
  refused(await other.callTool("take_task", { taskKey: KEY }));
  await silentFor(2 * HOURS + 60_000);
  accepted(await other.callTool("take_task", { taskKey: KEY }));

  const late = await holder.callTool("change_task_status", { taskKey: KEY, status: TARGET_COLUMN.id });
  refused(late);
  expect(late.text).toContain(`held by ${MEMBER_FULL_NAME}`);
  const direct = await request.patch(`/api/projects/${PROJECT_ID}/tasks/${taskId}/status`, { headers: ADMIN_AUTH, data: { status: TARGET_COLUMN.id } });
  expect(direct.status()).toBe(409);
  expect(await direct.json()).toMatchObject({ holdConflict: { user: { username: "member" } } });
});

test("reading anything from the holding session renews the hold and leaves the edit time alone", async ({ request }) => {
  const holder = await agent(request);
  accepted(await holder.callTool("take_task", { taskKey: KEY }));
  await silentFor(1.5 * HOURS);
  const edited = await storedUpdatedAt(taskId);

  accepted(await (await agent(request)).callTool("get_task", { taskKey: KEY }));
  expect(Date.now() - ((await stored())!.hold.renewedAt as Date).getTime()).toBeGreaterThan(HOURS);

  accepted(await holder.callTool("get_task", { taskKey: KEY }));
  expect(Date.now() - ((await stored())!.hold.renewedAt as Date).getTime()).toBeLessThan(60_000);
  expect(await storedUpdatedAt(taskId)).toBe(edited);
});

test("a session that came back under a new id takes its own task again with resume", async ({ request }) => {
  accepted(await (await agent(request)).callTool("take_task", { taskKey: KEY }));
  const back = await agent(request);
  const told = await back.callTool("take_task", { taskKey: KEY });
  refused(told);
  expect(told.text).toContain("resume: true");
  accepted(await back.callTool("take_task", { taskKey: KEY, resume: true }));
  refused(await (await agent(request, MEMBER_API_TOKEN)).callTool("take_task", { taskKey: KEY, resume: true }));
});

test("giving a task back restores the column and the assignee, and the history tells the story on the task page", async ({ page, request }) => {
  const holder = await agent(request);
  accepted(await holder.callTool("take_task", { taskKey: KEY }));
  accepted(await holder.callTool("release_task", { taskKey: KEY }));
  const back = (await stored())!;
  expect([back.status, String(back.assignee), String(back.assignedBy), back.hold]).toEqual([SPARE_COLUMN.id, String(MEMBER_ID), String(MEMBER_ID), undefined]);

  accepted(await (await agent(request, MEMBER_API_TOKEN)).callTool("take_task", { taskKey: KEY }));
  await signIn(page);
  // A person in the app is never held up by an agent
  const unseen = await page.request.delete(`/api/projects/${PROJECT_ID}/tasks/${taskId}/hold`, { headers: SAME_ORIGIN, data: { since: new Date(0).toISOString() } });
  expect(unseen.status()).toBe(409);
  const since = ((await stored())!.hold.takenAt as Date).toISOString();
  const taken = await page.request.delete(`/api/projects/${PROJECT_ID}/tasks/${taskId}/hold`, { headers: SAME_ORIGIN, data: { since } });
  expect(taken.status(), await taken.text()).toBe(200);

  await page.goto(`/projects/${PROJECT_KEY}/tasks/${NUMBER}`);
  await page.getByRole("tab", { name: /^History/ }).click();
  const history = page.locator("#task-panel-history");
  const showAll = history.getByRole("button", { name: /Show All \d+ Entries/ });
  await expect(history.getByRole("time").first()).toBeVisible();
  if (await showAll.isVisible()) await showAll.click();
  await expect(history.getByText(/took this task in an agent session$/)).toHaveCount(2);
  await expect(history.getByText(/gave this task back from an agent session$/)).toBeVisible();
  await expect(history.getByText(new RegExp(`took this task back from the agent session of ${MEMBER_FULL_NAME}$`))).toBeVisible();
});

test("the card, the row and the task name the session, and the board's answer stays unchanged while it works", async ({ page, request }) => {
  const holder = await agent(request, MEMBER_API_TOKEN);
  accepted(await holder.callTool("take_task", { taskKey: KEY }));
  const label = ((await stored())!.hold.sessionHash as string).slice(0, 4);
  const first = MEMBER_FULL_NAME.split(" ")[0];
  // The seed's worker run carries an age that moves on every read
  await tasks((c) => c.updateMany({ "execution.runId": { $exists: true } }, { $unset: { execution: "" } }));
  const board = `/api/projects/${PROJECT_ID}/tasks?view=board`;
  const etag = (await request.get(board, { headers: ADMIN_AUTH })).headers().etag;
  const poll = async () => (await request.get(board, { headers: { ...ADMIN_AUTH, "if-none-match": etag } })).status();
  expect(await poll()).toBe(304);
  await silentFor(20 * 60_000);
  expect(await poll()).toBe(304);
  accepted(await holder.callTool("get_task", { taskKey: KEY }));
  expect(await poll()).toBe(304);
  await silentFor(40 * 60_000);
  expect(await poll()).toBe(200);
  await silentFor(0);

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}`);
  await expect(page.getByTestId("card-hold-live")).toContainText(new RegExp(`${first}.*an API token.*${label}`));

  await page.getByRole("button", { name: "List", exact: true }).click();
  const row = page.getByRole("row", { name: /Wanted by two agents/ });
  await expect(row.getByTestId("row-hold-live")).toBeVisible();
  await expect(row.getByText(label)).toBeVisible();

  await silentFor(40 * 60_000);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${NUMBER}`);
  await expect(page.getByTestId("hold-quiet")).toBeVisible();
  await expect(page.getByText(`session ${label}`)).toBeVisible();
});

test("a person takes the task back on its page, and the session's next move is refused and says who did it", async ({ page, request }) => {
  const [holder, other] = [await agent(request, MEMBER_API_TOKEN), await agent(request)];
  accepted(await holder.callTool("take_task", { taskKey: KEY }));
  refused(await other.callTool("release_task", { taskKey: KEY }));
  expect((await request.delete(`/api/projects/${PROJECT_ID}/tasks/${taskId}/hold`, { headers: ADMIN_AUTH })).status()).toBe(409);

  await signIn(page);
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${NUMBER}`);
  await page.getByRole("button", { name: "Take It Back" }).click();
  await expect(page.getByRole("dialog")).toContainText(`goes to ${SPARE_COLUMN.label} and is assigned to ${MEMBER_FULL_NAME}`);
  await page.getByRole("dialog").getByRole("button", { name: "Take It Back" }).click();
  const line = page.getByText(`You took this task back from ${MEMBER_FULL_NAME}'s session.`);
  await expect(line).toBeFocused();
  await expect(page.getByRole("button", { name: "Take It Back" })).toBeHidden();
  expect((await stored())!.status).toBe(SPARE_COLUMN.id);

  for (const status of [TARGET_COLUMN.id, SOURCE_COLUMN.id]) {
    const late = await holder.callTool("change_task_status", { taskKey: KEY, status });
    refused(late);
    expect(late.text).toContain(`(@${ADMIN_USERNAME}) took ${KEY} back from this session`);
  }
  expect((await stored())!.status).toBe(SPARE_COLUMN.id);
  accepted(await holder.callTool("take_task", { taskKey: KEY }));
  accepted(await holder.callTool("change_task_status", { taskKey: KEY, status: TARGET_COLUMN.id }));
});

test("a skill that only moves the task takes the hold with the move, and a person's move in the app ends it", async ({ page, request }) => {
  const [one, two] = [await agent(request, MEMBER_API_TOKEN), await agent(request, MEMBER_API_TOKEN)];
  const started = await one.callTool("change_task_status", { taskKey: KEY, status: SOURCE_COLUMN.id });
  accepted(started);
  expect(started.parsed).toMatchObject({ hold: { since: ((await stored())!.hold.takenAt as Date).toISOString() } });
  refused(await two.callTool("change_task_status", { taskKey: KEY, status: SOURCE_COLUMN.id }));

  await signIn(page);
  const moved = await page.request.patch(`/api/projects/${PROJECT_ID}/tasks/${taskId}/status`, { headers: SAME_ORIGIN, data: { status: TARGET_COLUMN.id } });
  expect(moved.status(), await moved.text()).toBe(200);
  expect((await stored())!.hold).toBeUndefined();

  const asPerson = await page.request.post(`/api/projects/${PROJECT_ID}/tasks/${taskId}/hold`, { headers: SAME_ORIGIN, data: {} });
  expect(asPerson.status()).toBe(403);
});

test("another person's agent only moves a task that is not its own, so the agent of the one it belongs to takes it", async ({ request }) => {
  const moved = await (await agent(request)).callTool("change_task_status", { taskKey: KEY, status: SOURCE_COLUMN.id, minimal: true });
  accepted(moved);
  expect((moved.parsed as { notice: string }).notice).toContain(`${KEY} is assigned to ${MEMBER_FULL_NAME} (@member), so nothing holds it for this session`);
  const now = (await stored())!;
  expect([now.status, String(now.assignee), now.hold]).toEqual([SOURCE_COLUMN.id, String(MEMBER_ID), undefined]);
  accepted(await (await agent(request, MEMBER_API_TOKEN)).callTool("take_task", { taskKey: KEY }));
});

test("the REST route takes and gives back with a token, and a delete is refused meanwhile", async ({ request }) => {
  const hold = `/api/projects/${PROJECT_ID}/tasks/${taskId}/hold`;
  const taken = await request.post(hold, { headers: MEMBER_AUTH, data: {} });
  expect(taken.status(), await taken.text()).toBe(200);
  const deleted = await request.delete(`/api/projects/${PROJECT_ID}/tasks/${taskId}`, { headers: ADMIN_AUTH, data: {} });
  expect(deleted.status()).toBe(409);
  // A token alone names no session, so the same token again is somebody else until it says otherwise
  expect((await request.post(hold, { headers: MEMBER_AUTH, data: {} })).status()).toBe(409);
  expect((await request.delete(hold, { headers: MEMBER_AUTH })).status()).toBe(200);
});
