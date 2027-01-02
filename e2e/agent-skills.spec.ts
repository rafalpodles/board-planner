import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import mongoose from "mongoose";
import { ADMIN_AUTH, MEMBER_AUTH, SAME_ORIGIN } from "./api";
import { McpSession } from "./mcp";
import { cutOffAtTheRight, expectNoHorizontalPageScroll } from "./reachable";
import { ADMIN_ID, E2E_MONGODB_URI, MEMBER_API_TOKEN, MEMBER_ID, PROJECT_KEY, SPARE_COLUMN, WORKER_ID, seed, storedTask, taskFactory } from "./seed";
import { signIn } from "./session";

/** BP-1263. The skills of an agent: chosen in its editor, and read by a person's own coding agent over MCP. */

const AGENT = new mongoose.Types.ObjectId();

async function db() {
  if (mongoose.connection.readyState === 0) await mongoose.connect(E2E_MONGODB_URI);
  const handle = mongoose.connection.db;
  if (!handle) throw new Error("no database handle");
  return handle;
}

test.beforeEach(async () => {
  await seed();
  const handle = await db();
  const now = { createdAt: new Date(), updatedAt: new Date() };
  await handle.collection("agentblocks").insertOne({
    key: "implement", kind: "step", name: "Implement", description: "", builtIn: true, gateKind: "", params: {}, prompt: "", capability: "edit", ...now,
  });
  await handle.collection("agents").insertOne({
    _id: AGENT, name: "With skills", description: "", scope: "global", owner: null, project: null, builtIn: false,
    composition: { analysis: [], implementation: [{ key: "implement" }], verification: [], delivery: [] }, ...now,
  });
});

/** An agent that writes and pushes nothing is not saved */
async function givePush() {
  const handle = await db();
  await handle.collection("agentblocks").insertOne({
    key: "push", kind: "step", name: "Push", description: "", builtIn: true, gateKind: "", params: {}, prompt: "", capability: "read-only", deterministic: true, createdAt: new Date(), updatedAt: new Date(),
  });
  await handle.collection("agents").updateOne({ _id: AGENT }, { $set: { "composition.delivery": [{ key: "push" }] } });
}

test.afterEach(async () => {
  if (mongoose.connection.readyState !== 0) await mongoose.disconnect();
});

const skill = (name: string) => ({
  name,
  description: `What ${name} is for, in a sentence long enough to need the whole row of a phone`,
  files: [{ path: "SKILL.md", text: `How to do ${name}.` }, { path: "more/notes.md", text: "More." }],
});

async function addSkills(request: APIRequestContext, ...names: string[]) {
  for (const name of names) {
    const made = await request.post("/api/skills", { headers: SAME_ORIGIN, data: skill(name) });
    expect(made.status(), await made.text()).toBe(201);
  }
}

const chosen = (page: Page) => page.getByTestId("bucket-skills").getByRole("listitem");
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

for (const width of [1280, 375]) {
  test(`a skill is added to an agent, saved, and taken off at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await signIn(page);
    await addSkills(page.request, "release-notes", "review");
    await givePush();
    await page.goto(`/agents/${AGENT}`);
    await expect(page.getByText("Drag a skill here.")).toBeVisible();

    await button(page, "Add review").click();
    await button(page, "Add release-notes").click();
    await expect(chosen(page)).toHaveCount(2);
    await expect(button(page, "Added release-notes")).toBeFocused();
    await expectNoHorizontalPageScroll(page);
    expect(await cutOffAtTheRight(page)).toEqual([]);

    await button(page, "Save").click();
    await expect(button(page, "Saved")).toBeVisible();
    await page.reload();
    await expect(chosen(page)).toContainText(["review", "release-notes"]);

    await button(page, "Remove review").click();
    await button(page, "Save").click();
    await expect(button(page, "Saved")).toBeVisible();
    await page.reload();
    await expect(chosen(page)).toHaveCount(1);
    await expect(chosen(page)).toContainText("release-notes");
  });
}

test("a skill is dragged among the agent's skills, and not among its steps", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await signIn(page);
  await addSkills(page.request, "review");
  await page.goto(`/agents/${AGENT}`);
  await expect(page.getByText("Drag a skill here.")).toBeVisible();

  const from = page.getByRole("complementary").getByText("review", { exact: true });
  const dragTo = async (bucket: string) => {
    await from.scrollIntoViewIfNeeded();
    const start = (await from.boundingBox())!;
    await page.mouse.move(start.x + 5, start.y + 5);
    await page.mouse.down();
    await page.mouse.move(start.x - 20, start.y + 5, { steps: 5 });
    const end = (await page.getByTestId(bucket).boundingBox())!;
    await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 10 });
    await page.mouse.up();
  };

  await dragTo("bucket-delivery");
  await expect(page.getByTestId("bucket-delivery").getByRole("listitem")).toHaveCount(0);
  await expect(chosen(page)).toHaveCount(0);
  await dragTo("bucket-skills");
  await expect(chosen(page)).toHaveCount(1);
});

test("an agent with skills says that the workers are too old to use them", async ({ page }) => {
  const workers = (await db()).collection("workers");
  const says = page.getByTestId("bucket-skills").getByRole("status");
  await workers.updateOne({ _id: WORKER_ID }, { $set: { owner: ADMIN_ID } });
  await givePush();
  await signIn(page);
  await addSkills(page.request, "review");
  await page.goto(`/agents/${AGENT}`);
  await expect(button(page, "Add review")).toBeVisible();
  await expect(says).toHaveCount(0);
  await button(page, "Add review").click();
  await expect(says).toHaveText("Your workers need a newer version to use skills.");

  await workers.updateOne({ _id: WORKER_ID }, { $set: { capabilities: ["skills"] } });
  await button(page, "Save").click();
  await expect(button(page, "Saved")).toBeVisible();
  const read = page.waitForResponse((response) => response.url().endsWith("/api/skills/workers"));
  await page.reload();
  expect(await (await read).json()).toEqual({ outdatedWorkers: null });
  await expect(chosen(page)).toHaveCount(1);
  await expect(says).toHaveCount(0);
});

test("a step moves past the skills to the next phase with the arrow keys", async ({ page }) => {
  await signIn(page);
  await page.goto(`/agents/${AGENT}`);
  const step = page.getByTestId("bucket-implementation").locator("li [aria-roledescription]");
  await step.focus();
  await page.keyboard.press("Space");
  for (let press = 0; press < 3; press++) {
    // dnd-kit measures again on an animation frame
    await page.waitForTimeout(250);
    await page.keyboard.press("ArrowDown");
  }
  await page.waitForTimeout(250);
  await page.keyboard.press("Space");
  await expect(page.getByTestId("bucket-delivery").getByRole("listitem")).toHaveCount(1);
  await expect(page.getByTestId("bucket-implementation").getByRole("listitem")).toHaveCount(0);
});

test("a member sees a global agent's skills and cannot change them", async ({ page, browser }) => {
  const admin = await browser.newPage();
  await signIn(admin);
  await addSkills(admin.request, "review");
  const { _id } = (await (await admin.request.get("/api/skills")).json())[0];
  const put = await admin.request.put(`/api/agents/${AGENT}`, { headers: SAME_ORIGIN, data: { skills: [_id] } });
  expect(put.status(), await put.text()).toBe(200);
  await admin.close();

  await (await db()).collection("workers").updateOne({ _id: WORKER_ID }, { $set: { owner: ADMIN_ID } });
  await signIn(page, "member");
  const read = page.waitForResponse((response) => response.url().endsWith("/api/skills/workers"));
  await page.goto(`/agents/${AGENT}`);
  await expect(chosen(page)).toContainText("review");
  // Somebody else's machine, which a member is not told about
  expect(await (await read).json()).toEqual({ outdatedWorkers: null });
  await expect(page.getByTestId("bucket-skills").getByRole("status")).toHaveCount(0);
  await expect(page.getByTestId("bucket-skills").getByRole("button")).toHaveCount(0);
  expect((await page.request.put(`/api/agents/${AGENT}`, { headers: SAME_ORIGIN, data: { skills: [] } })).status()).toBe(403);
});

test("over MCP a member reads the library, a task names it, and a token chooses from it but never writes to it", async ({ page, request }) => {
  await signIn(page);
  await addSkills(page.request, "release-notes", "review");

  const member = new McpSession(request, MEMBER_API_TOKEN);
  await member.open();
  const listed = (await member.callTool("list_skills")).parsed as { name: string; version: number }[];
  expect(listed.map(({ name, version }) => [name, version])).toEqual([["release-notes", 1], ["review", 1]]);
  expect((await member.callTool("get_skill", { name: "review" })).parsed).toMatchObject({ version: 1, source: { kind: "manual" }, text: "How to do review." });
  expect((await member.callTool("get_skill", { name: "review", file: "more/notes.md" })).parsed.text).toBe("More.");
  expect((await request.get("/api/skills")).status()).toBe(401);

  const { organisation } = await storedTask(1);
  await (await db())
    .collection("tasks")
    .insertOne(taskFactory(new Date())({ taskNumber: 302, title: "Needs skills", status: SPARE_COLUMN.id, assignee: MEMBER_ID, assignedBy: MEMBER_ID, organisation }));
  const taken = await member.callTool("take_task", { taskKey: `${PROJECT_KEY}-302` });
  expect(taken.parsed, taken.text).toMatchObject({ taken: true, skills: ["release-notes", "review"] });

  const { _id } = (await (await request.get("/api/skills", { headers: MEMBER_AUTH })).json())[0];
  expect((await request.put(`/api/agents/${AGENT}`, { headers: ADMIN_AUTH, data: { skills: [_id] } })).status()).toBe(200);
  expect((await request.post("/api/skills", { headers: ADMIN_AUTH, data: skill("third") })).status()).toBe(403);
});
