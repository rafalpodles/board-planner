import { test, expect, type Page } from "@playwright/test";
import mongoose from "mongoose";
import {
  ADMIN_ID,
  BOARD_URL,
  BUILD_GATE_HANDOVER_AGENT_ID,
  BUILD_GATE_HANDOVER_AGENT_NAME,
  CODEX_HANDOVER_AGENT_ID,
  CODEX_HANDOVER_AGENT_NAME,
  E2E_MONGODB_URI,
  OWNER_ID,
  PROJECT_AGENT_ID,
  PROJECT_ID,
  PROJECT_KEY,
  WORKER_ID,
  removeAllTasks,
  seed,
  seedAgents,
  seedBuildGateHandover,
  seedCodexHandover,
  seedMachine,
  seedMcpConnection,
} from "./seed";
import { signIn } from "./session";
import { SAME_ORIGIN } from "./api";

/**
 * BP-1154. One prompt for the person's coding agent, and a screen that ticks off what the agent has
 * done, read from the board rather than from anything the agent says. Here the agent's work is
 * written straight to the database, the way its MCP calls and the machine's enrolment would leave
 * it; what is under test is that the screen notices each piece and that Run hands the first task
 * to this person's machine through the ordinary task route.
 */

const REMOTE = "https://github.com/e2e/agent-setup";

test.beforeEach(async () => {
  await seed();
  await seedAgents();
  await removeAllTasks();
});

const step = (page: Page, key: string) => page.getByTestId(`setup-step-${key}`);

async function openSetup(page: Page) {
  await signIn(page, "admin");
  const first = page.waitForResponse((res) => res.url().includes("/api/onboarding/agent-setup") && res.status() === 200);
  await page.goto("/setup/agent");
  return (await first).json() as Promise<{ since: string; prompt: string }>;
}

async function db() {
  return (await mongoose.connect(E2E_MONGODB_URI)).connection.db!;
}

test("the prompt is built for this instance and the screen waits on the agent first", async ({ page }) => {
  const setup = await openSetup(page);
  const origin = new URL(page.url()).origin;

  expect(setup.prompt).toContain(`${origin}/api/mcp`);
  await expect(page.getByTestId("setup-prompt")).toContainText(`--connect '${origin}'`);
  await expect(page.getByTestId("setup-prompt")).toContainText("Install the Board Planner skill");
  await expect(step(page, "agent")).toHaveAttribute("data-state", "waiting");
  await expect(step(page, "board")).toHaveAttribute("data-state", "todo");
  await expect(page.getByTestId("run-first-task")).toHaveCount(0);
});

test("a board made before the screen opened is not taken for the agent's work", async ({ page }) => {
  const handle = await db();
  await handle.collection("projects").updateOne(
    { _id: PROJECT_ID },
    { $set: { createdBy: ADMIN_ID, createdAt: new Date(Date.now() - 60 * 60_000), repositoryUrl: REMOTE } }
  );
  await mongoose.disconnect();

  await openSetup(page);
  await page.waitForTimeout(3_500);
  await expect(step(page, "board")).not.toHaveAttribute("data-state", "done");
});

test("a full board made by hand after a visit to New Project is not one waiting for its first task", async ({ page }) => {
  await openSetup(page);
  await page.goto("/projects/new?by=hand");
  await expect(page.getByRole("heading", { name: "New Project" })).toBeVisible();
  const handle = await db();
  await handle.collection("projects").updateOne(
    { _id: PROJECT_ID },
    { $set: { createdBy: ADMIN_ID, createdAt: new Date(), repositoryUrl: REMOTE, githubRepo: "", "worker.enabled": true, "worker.agent": PROJECT_AGENT_ID } }
  );
  await handle.collection("workers").updateOne(
    { _id: WORKER_ID },
    { $set: { owner: ADMIN_ID, repos: [{ remote: `${REMOTE}.git`, path: "/e2e/agent-setup" }], lastSeenAt: new Date() } }
  );
  await mongoose.disconnect();
  for (const title of ["The oldest task", "Another one"]) {
    const created = await page.request.post(`/api/projects/${PROJECT_ID}/tasks`, { headers: SAME_ORIGIN, data: { title } });
    expect(created.status()).toBe(201);
  }

  await page.goto(`/setup/agent?project=${PROJECT_KEY}`);
  await expect(step(page, "machine")).toHaveAttribute("data-state", "done");
  await expect(step(page, "task")).toHaveCount(0);
  await expect(page.getByTestId("run-first-task")).toHaveCount(0);
  await expect(page.getByTestId("setup-prompt")).not.toContainText("first task");
});

test("each row ticks as the agent's work lands, and Run hands the first task to this Mac", async ({ page }) => {
  await openSetup(page);
  await expect(step(page, "agent")).toHaveAttribute("data-state", "waiting");

  await seedMcpConnection(ADMIN_ID);
  await expect(step(page, "agent")).toHaveAttribute("data-state", "done", { timeout: 10_000 });

  const handle = await db();
  await handle.collection("projects").updateOne(
    { _id: PROJECT_ID },
    { $set: { createdBy: ADMIN_ID, createdAt: new Date(), repositoryUrl: REMOTE, githubRepo: "", "worker.enabled": false } }
  );
  await expect(step(page, "board")).toHaveAttribute("data-state", "done", { timeout: 10_000 });
  await expect(step(page, "gates")).toHaveAttribute("data-state", "waiting");

  await handle.collection("projects").updateOne({ _id: PROJECT_ID }, { $set: { "worker.agent": PROJECT_AGENT_ID } });
  await expect(step(page, "gates")).toHaveAttribute("data-state", "done", { timeout: 10_000 });

  await handle.collection("workers").updateOne(
    { _id: WORKER_ID },
    { $set: { owner: ADMIN_ID, repos: [{ remote: `${REMOTE}.git`, path: "/e2e/agent-setup" }], lastSeenAt: new Date() } }
  );
  await expect(step(page, "machine")).toContainText("runs are off", { timeout: 10_000 });
  await handle.collection("projects").updateOne({ _id: PROJECT_ID }, { $set: { "worker.enabled": true } });
  await expect(step(page, "machine")).toHaveAttribute("data-state", "done", { timeout: 10_000 });
  await mongoose.disconnect();

  await expect(page.getByTestId("run-first-task")).toHaveCount(0);
  const created = await page.request.post(`/api/projects/${PROJECT_ID}/tasks`, {
    headers: SAME_ORIGIN,
    data: { title: "Add a Running locally section to README.md" },
  });
  expect(created.status()).toBe(201);
  const task = await created.json();
  await expect(step(page, "task")).toHaveAttribute("data-state", "done", { timeout: 10_000 });

  const run = page.getByTestId("run-first-task");
  await expect(run).toHaveText(`Run ${PROJECT_KEY}-${task.taskNumber}`);
  await run.click();
  await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_KEY}/tasks/${task.taskNumber}$`));

  const stored = await (await db()).collection("tasks").findOne({ _id: new mongoose.Types.ObjectId(String(task._id)) });
  await mongoose.disconnect();
  expect(String(stored?.agent)).toBe(String(PROJECT_AGENT_ID));
  expect(String(stored?.assignee)).toBe(String(ADMIN_ID));
  expect(stored?.status).toBe("todo");
});

/**
 * BP-1155. The same screen is where a new board starts — an admin's empty list and New project —
 * and, for a board that exists, where an invitee lands and where an empty board's owner is sent.
 */

const heading = (page: Page, name: string) => page.getByRole("heading", { level: 1, name });
const NEW_BOARD_HEADING = "Let Your Coding Agent Set This Up";
const BOARD_HEADING = `Let your coding agent connect this Mac to ${PROJECT_KEY}`;

async function ownMachine(owner: mongoose.Types.ObjectId) {
  await (await db()).collection("workers").updateOne({ _id: WORKER_ID }, { $set: { owner, repos: [], lastSeenAt: new Date() } });
  await mongoose.disconnect();
}

async function finishedRunOn(owner: mongoose.Types.ObjectId) {
  await ownMachine(owner);
  const now = new Date();
  await (await db()).collection("agentruns").insertOne({
    project: PROJECT_ID,
    task: null,
    taskKey: `${PROJECT_KEY}-1`,
    worker: WORKER_ID,
    agent: PROJECT_AGENT_ID,
    agentName: "Default",
    outcome: "delivered",
    refusedBy: "",
    detail: "opened a pull request",
    startedAt: new Date(now.getTime() - 10 * 60_000),
    finishedAt: now,
    costUsd: 0,
    organisation: (await (await db()).collection("projects").findOne({ _id: PROJECT_ID }))!.organisation,
    createdAt: now,
    updatedAt: now,
  });
  await mongoose.disconnect();
}

test("New project starts from the coding agent, with the wizard one link away", async ({ page }) => {
  await signIn(page, "admin");
  await page.goto("/projects/new");
  await expect(heading(page, NEW_BOARD_HEADING)).toBeVisible();
  await expect(page.getByTestId("setup-prompt")).toContainText("create_project");

  await page.getByTestId("setup-by-hand").click();
  await expect(page).toHaveURL(/\/projects\/new\?by=hand$/);
  await expect(page.getByRole("heading", { name: "New Project" })).toBeVisible();
});

test("an existing board's setup asks for the agent and this Mac, and creates no board", async ({ page }) => {
  await signIn(page, "admin");
  await page.goto(`/setup/agent?project=${PROJECT_KEY}`);
  await expect(heading(page, BOARD_HEADING)).toBeVisible();

  const prompt = page.getByTestId("setup-prompt");
  await expect(prompt).toContainText(`the board ${PROJECT_KEY}`);
  await expect(prompt).toContainText("--connect");
  await expect(prompt).not.toContainText("create_project");
  await expect(step(page, "agent")).toHaveAttribute("data-state", "waiting");
  await expect(step(page, "machine")).toBeVisible();
  await expect(step(page, "task")).toBeVisible();
  await expect(step(page, "board")).toHaveCount(0);
  await expect(step(page, "gates")).toHaveCount(0);
  await expect(page.getByTestId("setup-skip")).toHaveAttribute("href", `/projects/${PROJECT_KEY}`);
});

test("with a Mac already connected, the prompt installs nothing and the row opens that Mac's boards", async ({ page }) => {
  await ownMachine(ADMIN_ID);
  await seedMcpConnection(ADMIN_ID);
  await signIn(page, "admin");
  await page.goto(`/setup/agent?project=${PROJECT_KEY}`);

  const prompt = page.getByTestId("setup-prompt");
  await expect(prompt).toContainText("already connected");
  await expect(prompt).not.toContainText("brew install");
  await expect(prompt).not.toContainText("--connect");

  const machine = step(page, "machine");
  await expect(machine).toContainText(`Add ${PROJECT_KEY} to the boards of`);
  await machine.getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`/settings/workers/${WORKER_ID}/projects$`));
});

test("an empty board points its owner at the setup, from the board and from its Workers settings", async ({ page }) => {
  await signIn(page, "owner");
  await page.goto(`/projects/${PROJECT_KEY}`);
  const banner = page.getByTestId("agent-setup-banner");
  await expect(banner).toBeVisible();
  await expect(banner.getByRole("link")).toHaveAttribute("href", `/setup/agent?project=${PROJECT_KEY}`);

  await page.goto(`/projects/${PROJECT_KEY}/settings`);
  await page.getByRole("button", { name: "Workers", exact: true }).first().click();
  await expect(page.getByTestId("workers-agent-setup")).toHaveAttribute("href", `/setup/agent?project=${PROJECT_KEY}`);
});

test("a member, who cannot manage the board's machines, is not even asked about it", async ({ page }) => {
  const asked: string[] = [];
  page.on("request", (req) => {
    if (req.url().includes("/api/onboarding/agent-setup")) asked.push(req.url());
  });
  await signIn(page, "owner");
  await page.goto(`/projects/${PROJECT_KEY}`);
  await expect(page.getByTestId("agent-setup-banner")).toBeVisible();
  expect(asked.length).toBeGreaterThan(0);

  asked.length = 0;
  await signIn(page, "member");
  await page.goto(`/projects/${PROJECT_KEY}`);
  await expect(page.getByRole("heading", { name: "No tasks yet" })).toBeVisible();
  await page.waitForTimeout(1_000);
  expect(asked).toHaveLength(0);
  await expect(page.getByTestId("agent-setup-banner")).toHaveCount(0);
});

test("once a machine of theirs has finished a run, nobody is sent to the setup again", async ({ page }) => {
  await signIn(page, "owner");
  await page.goto(`/setup/agent?project=${PROJECT_ID}&first=1`);
  await expect(heading(page, BOARD_HEADING)).toBeVisible();

  await finishedRunOn(OWNER_ID);
  await page.goto(`/setup/agent?project=${PROJECT_ID}&first=1`);
  await expect(page).toHaveURL(BOARD_URL);

  await page.goto(`/setup/agent?project=${PROJECT_KEY}`);
  await expect(heading(page, BOARD_HEADING)).toBeVisible();
});

test("an admin whose machine has finished a run gets New project's wizard straight away", async ({ page }) => {
  await finishedRunOn(ADMIN_ID);
  await signIn(page, "admin");
  await page.goto("/projects/new");
  await expect(page.getByRole("heading", { name: "New Project" })).toBeVisible();
  await expect(heading(page, NEW_BOARD_HEADING)).toHaveCount(0);
});

/** BP-1191. With no default agent the finished setup said its waiting task was "no longer waiting". */
test("a finished setup on a board with no default agent says what the first task lacks, and Run comes once it has one", async ({ page }) => {
  await seedMcpConnection(ADMIN_ID);
  const handle = await db();
  await handle.collection("projects").updateOne(
    { _id: PROJECT_ID },
    { $set: { repositoryUrl: REMOTE, githubRepo: "", "worker.enabled": true }, $unset: { "worker.agent": "" } }
  );
  await handle.collection("workers").updateOne(
    { _id: WORKER_ID },
    { $set: { owner: ADMIN_ID, repos: [{ remote: `${REMOTE}.git`, path: "/e2e/agent-setup" }], lastSeenAt: new Date() } }
  );
  await mongoose.disconnect();

  await signIn(page, "admin");
  await page.goto(`/setup/agent?project=${PROJECT_KEY}`);
  await expect(step(page, "machine")).toHaveAttribute("data-state", "done");
  const created = await page.request.post(`/api/projects/${PROJECT_ID}/tasks`, {
    headers: SAME_ORIGIN,
    data: { title: "Add a Running locally section to README.md" },
  });
  expect(created.status()).toBe(201);
  const { taskNumber } = await created.json();

  const lacks = page.getByTestId("setup-needs-agent");
  await expect(lacks).toContainText(`${PROJECT_KEY} has no default agent, so nothing can run its first task yet.`, { timeout: 10_000 });
  await expect(page.getByTestId("setup-finished")).toHaveCount(0);
  await expect(page.getByTestId("run-first-task")).toHaveCount(0);
  await expect(lacks.getByRole("link", { name: `Open ${PROJECT_KEY}-${taskNumber}` })).toHaveAttribute(
    "href",
    `/projects/${PROJECT_KEY}/tasks/${taskNumber}`
  );
  await expect(lacks.getByRole("link", { name: "Set a Default Agent" })).toHaveAttribute(
    "href",
    `/projects/${PROJECT_KEY}/settings?section=workers`
  );

  await (await db()).collection("projects").updateOne({ _id: PROJECT_ID }, { $set: { "worker.agent": PROJECT_AGENT_ID } });
  await mongoose.disconnect();
  await expect(page.getByTestId("run-first-task")).toHaveText(`Run ${PROJECT_KEY}-${taskNumber}`, { timeout: 10_000 });
  await expect(lacks).toHaveCount(0);

  await page.getByTestId("run-first-task").click();
  await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_KEY}/tasks/${taskNumber}$`));
});

/**
 * BP-1249. The Mac row ticked for any live machine, so a board whose checks no connected machine can
 * run showed Run and then waited for ever. The row, Run and the board's setup guide now read the
 * judgement the task screen has.
 */
test.describe("a connected Mac that cannot do the board's work", () => {
  const ALL = ["gate-commands", "multi-repository", "agent-claude", "agent-codex"];
  const REFUSED = { project: PROJECT_ID, reason: "no package-lock.json" };
  const mac = (over: Parameters<typeof seedMachine>[1] = {}) => seedMachine(`${REMOTE}.git`, { owner: ADMIN_ID, capabilities: ALL, ...over });

  async function readyBoard(agent: mongoose.Types.ObjectId) {
    await seedMcpConnection(ADMIN_ID);
    await (await db()).collection("projects").updateOne(
      { _id: PROJECT_ID },
      { $set: { repositoryUrl: REMOTE, githubRepo: "", "worker.enabled": true, "worker.agent": agent } }
    );
    await mongoose.disconnect();
  }

  async function openWithFirstTask(page: Page) {
    await signIn(page, "admin");
    await page.goto(`/setup/agent?project=${PROJECT_KEY}`);
    await expect(step(page, "agent")).toHaveAttribute("data-state", "done");
    const created = await page.request.post(`/api/projects/${PROJECT_ID}/tasks`, {
      headers: SAME_ORIGIN,
      data: { title: "Add a Running locally section to README.md" },
    });
    expect(created.status()).toBe(201);
    await expect(step(page, "task")).toHaveAttribute("data-state", "done", { timeout: 10_000 });
  }

  async function setupAnswer(page: Page) {
    const answer = await page.waitForResponse((res) => res.url().includes("/api/onboarding/agent-setup") && res.status() === 200);
    return (await answer.json()) as { run: unknown };
  }

  async function guideMachineStep(page: Page) {
    const read = page.waitForResponse((res) => res.request().method() === "GET" && new URL(res.url()).pathname.endsWith("/setup-guide"));
    await page.goto(`/projects/${PROJECT_KEY}`);
    const guide = (await (await read).json()) as { steps: { id: string; done: boolean }[] };
    return guide.steps.find((s) => s.id === "machine");
  }

  test("whose checkout refuses the checks keeps the row open until a second Mac can run them", async ({ page }) => {
    await seedBuildGateHandover();
    await readyBoard(BUILD_GATE_HANDOVER_AGENT_ID);
    await mac({ gatesRefused: [REFUSED] });
    await openWithFirstTask(page);

    const row = step(page, "machine");
    await expect(row).toHaveAttribute("data-state", "waiting");
    await expect(row).toContainText(
      `The agent "${BUILD_GATE_HANDOVER_AGENT_NAME}" has a build or test gate, and your machines take no task with one from this board: no package-lock.json. Fix that, or set this board's own commands in Project settings → Workers.`
    );
    expect((await setupAnswer(page)).run).toBeNull();
    await expect(page.getByTestId("run-first-task")).toHaveCount(0);

    expect(await guideMachineStep(page)).toMatchObject({ done: false });
    await page.goto(`/setup/agent?project=${PROJECT_KEY}`);
    await row.getByRole("link", { name: "Project settings → Workers" }).click();
    await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_KEY}/settings\\?section=workers$`));
    await expect(page.getByRole("heading", { name: "Autonomous Workers" })).toBeVisible();

    await mac({ beside: true });
    await page.goto(`/setup/agent?project=${PROJECT_KEY}`);
    await expect(row).toHaveAttribute("data-state", "done");
    await expect(page.getByTestId("run-first-task")).toBeVisible();
    expect(await guideMachineStep(page)).toMatchObject({ done: true });
  });

  test("without the agent's coding tool names the tool, and the task's own agent is the one judged", async ({ page }) => {
    await seedCodexHandover();
    await readyBoard(CODEX_HANDOVER_AGENT_ID);
    await mac({ capabilities: ALL.filter((capability) => capability !== "agent-codex") });
    await openWithFirstTask(page);

    const row = step(page, "machine");
    await expect(row).toHaveAttribute("data-state", "waiting");
    await expect(row).toContainText(
      `The agent "${CODEX_HANDOVER_AGENT_NAME}" runs on Codex, and none of your machines can run it. Sign in on one of them (codex login) and restart its worker, or choose another agent.`
    );
    expect((await setupAnswer(page)).run).toBeNull();

    await (await db()).collection("tasks").updateMany({ project: PROJECT_ID }, { $set: { agent: PROJECT_AGENT_ID } });
    await mongoose.disconnect();
    await expect(row).toHaveAttribute("data-state", "done", { timeout: 10_000 });
    await expect(page.getByTestId("run-first-task")).toBeVisible();
  });

  test("says nothing about it on a board that already had tasks, where the oldest names an agent of its own", async ({ page }) => {
    await seedCodexHandover();
    await readyBoard(PROJECT_AGENT_ID);
    await mac({ capabilities: ALL.filter((capability) => capability !== "agent-codex") });
    await signIn(page, "admin");
    const created = await page.request.post(`/api/projects/${PROJECT_ID}/tasks`, { headers: SAME_ORIGIN, data: { title: "An older task" } });
    expect(created.status()).toBe(201);
    await (await db()).collection("tasks").updateMany({ project: PROJECT_ID }, { $set: { agent: CODEX_HANDOVER_AGENT_ID } });
    await mongoose.disconnect();

    await page.goto(`/setup/agent?project=${PROJECT_KEY}`);
    await expect(step(page, "machine")).toHaveAttribute("data-state", "done");
    await expect(step(page, "task")).toHaveCount(0);
    expect(await guideMachineStep(page)).toMatchObject({ done: true });
  });

  test("is judged for the same agent by the guide, opened by key, after an invitation opened the setup by id", async ({ page }) => {
    await seedCodexHandover();
    await readyBoard(PROJECT_AGENT_ID);
    await mac({ capabilities: ALL.filter((capability) => capability !== "agent-codex") });
    await signIn(page, "admin");
    await page.goto(`/setup/agent?project=${PROJECT_ID}&first=1`);
    await expect(step(page, "machine")).toHaveAttribute("data-state", "done");
    const created = await page.request.post(`/api/projects/${PROJECT_ID}/tasks`, { headers: SAME_ORIGIN, data: { title: "A first task" } });
    expect(created.status()).toBe(201);
    await (await db()).collection("tasks").updateMany({ project: PROJECT_ID }, { $set: { agent: CODEX_HANDOVER_AGENT_ID } });
    await mongoose.disconnect();

    await expect(step(page, "machine")).toHaveAttribute("data-state", "waiting", { timeout: 10_000 });
    expect(await guideMachineStep(page)).toMatchObject({ done: false });
    await page.goto(`/setup/agent?project=${PROJECT_KEY}`);
    await expect(step(page, "machine")).toHaveAttribute("data-state", "waiting");
  });

  test("whose worker is too old for the board's own commands is not ticked by a newer one that is switched off", async ({ page }) => {
    await readyBoard(PROJECT_AGENT_ID);
    await (await db()).collection("projects").updateOne(
      { _id: PROJECT_ID },
      { $set: { "worker.policy.testCommand": "pytest", "worker.policyOverrides": ["testCommand"] } }
    );
    await mongoose.disconnect();
    await mac({ capabilities: ["agent-claude", "agent-codex"] });
    await mac({ beside: true, seenAgoMs: 24 * 60 * 60_000 });
    await openWithFirstTask(page);

    await expect(step(page, "machine")).toHaveAttribute("data-state", "waiting");
    await expect(step(page, "machine")).toContainText("its worker is too old");
    expect((await setupAnswer(page)).run).toBeNull();
    await expect(page.getByTestId("run-first-task")).toHaveCount(0);
  });
});
