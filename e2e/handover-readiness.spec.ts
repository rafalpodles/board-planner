import { test, expect, type APIRequestContext, type Page, type Request } from "@playwright/test";
import {
  seed,
  seedAgents,
  seedMemberHandover,
  seedMachine,
  seedCodexHandover,
  setBoardReadiness,
  blockTask,
  setTaskStatus,
  spendAttempts,
  MEMBER_HANDOVER_TASK_ID,
  MEMBER_BACKLOG_TASK_ID,
  PROJECT_KEY,
  PROJECT_ID,
  PROJECT_AGENT_NAME,
  PROJECT_AGENT_DESCRIPTION,
  MERGING_AGENT_NAME,
  MERGING_AGENT_DESCRIPTION,
  HANDOVER_REPOSITORY,
  MEMBER_HANDOVER_TASK_NUMBER,
  MEMBER_BACKLOG_TASK_NUMBER,
  MEMBER_MACHINE_ID,
  WORKER_CREDENTIAL,
  CODEX_HANDOVER_AGENT_NAME,
  ADMIN_ID,
  BUILD_GATE_HANDOVER_AGENT_ID,
  seedBuildGateHandover,
  seedGatedCodexHandover,
  BUILD_GATE_HANDOVER_AGENT_NAME,
} from "./seed";
import { signIn } from "./session";

/**
 * BP-727, BP-728, BP-731. A member sets a task up exactly as the rail asks and nothing runs. The
 * rail has to say why, all at once, including what the board itself lacks and who can fix it —
 * and once nothing is missing, what it is waiting for.
 */

test.beforeEach(async () => {
  await seed();
  await seedAgents();
  await seedMemberHandover();
});

const notice = (page: Page) => page.getByRole("complementary").getByTestId("handover-notice");
const waiting = (page: Page) => page.getByRole("complementary").getByTestId("handover-waiting");
const problems = (page: Page) => notice(page).getByTestId("handover-problem");

/** The member's machine reporting in, exactly as worker/src/registration.ts does */
async function machineSays(request: APIRequestContext, body: Record<string, unknown>, capabilities?: string) {
  const response = await request.post(`/api/workers/${MEMBER_MACHINE_ID}/heartbeat`, {
    headers: {
      Authorization: `Bearer ${WORKER_CREDENTIAL}`,
      "x-worker-id": String(MEMBER_MACHINE_ID),
      "x-cp-protocol": "1",
      ...(capabilities === undefined ? {} : { "x-cp-capabilities": capabilities }),
    },
    data: body,
  });
  expect(response.status(), await response.text()).toBe(200);
}

const isHandoverRead = (req: Request) => req.method() === "GET" && req.url().endsWith("/handover");

async function readAgain(page: Page) {
  const reads: string[] = [];
  page.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (req.method() === "GET" && /\/(handover|tasks\/[^/]+)$/.test(path)) reads.push(path);
  });
  const focusRead = page.waitForRequest(isHandoverRead);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  const response = await (await focusRead).response();
  expect(response?.status()).toBe(200);
  return { readiness: await response!.json(), reads };
}

async function openAs(page: Page, who: "admin" | "member", taskNumber = MEMBER_HANDOVER_TASK_NUMBER) {
  await signIn(page, who);
  const readiness = page.waitForResponse((res) => isHandoverRead(res.request()));
  await page.goto(`/projects/${PROJECT_KEY}/tasks/${taskNumber}`);
  const response = await readiness;
  expect(response.status()).toBe(200);
  await expect(page.getByText(`${PROJECT_KEY}-${taskNumber}`).first()).toBeVisible();
  return response.json();
}

test.describe("a member's own task, as the board changes under it", () => {
  // No machine can serve a board with no repository, so connecting one is not yet the advice
  // BP-763: who can fix it is the owner's role, never the owner's name — on screen or on the wire
  test("a board with no repository says so and who can fix it, without naming anyone or machines", async ({
    page,
  }) => {
    const readiness = await openAs(page, "member");

    await expect(notice(page)).toHaveAttribute("data-reason", "no-repository");
    await expect(problems(page)).toHaveCount(0);
    await expect(notice(page)).toHaveText(
      "Nothing will run this yet. This board names no repository, so no machine can match it; the board's owner can add one in Project settings → Integrations."
    );
    await expect(notice(page)).not.toContainText("E2E Owner");
    expect(readiness).not.toHaveProperty("owners");
    expect(JSON.stringify(readiness)).not.toContain("E2E Owner");
  });

  test("a reader who may change the board is told they can fix it, and the answer names nobody", async ({
    page,
  }) => {
    const readiness = await openAs(page, "admin");

    await expect(notice(page)).toHaveAttribute("data-reason", "no-repository");
    await expect(notice(page)).toContainText("; you can add one in Project settings → Integrations.");
    expect(readiness.permissions).toContain("integration.manage");
    expect(readiness).not.toHaveProperty("owners");
    expect(JSON.stringify(readiness)).not.toContain("E2E Owner");
  });

  test("agent runs switched off say so as one sentence when that is all that is missing", async ({
    page,
  }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: false });
    await seedMachine("git@github.com:e2e/handover-board.git");
    await openAs(page, "member");

    await expect(notice(page)).toHaveAttribute("data-reason", "runs-off");
    await expect(problems(page)).toHaveCount(0);
    await expect(notice(page)).toHaveText(
      "Nothing will run this yet. Agent runs are off for this board; the board's owner can switch them on in Project settings → Workers."
    );
  });

  // BP-736: the owner switched runs on and an instance admin locked them off; the lock wins, and
  // only an instance admin can lift it — the board's owner is not pointed at for it
  test("a locked board whose owner switched runs on does not read as ready", async ({ page }) => {
    await setBoardReadiness({
      repositoryUrl: HANDOVER_REPOSITORY,
      workerEnabled: true,
      lockedByInstance: true,
    });
    await seedMachine("git@github.com:e2e/handover-board.git");
    await openAs(page, "member");

    await expect(notice(page)).toHaveAttribute("data-reason", "runs-locked");
    await expect(notice(page)).toHaveText(
      "Nothing will run this yet. An admin has locked agent runs off for this board; an admin can lift the lock in Project settings → Workers."
    );
    await expect(waiting(page)).toHaveCount(0);
  });

  test("an admin reading a locked board is told they can lift it", async ({ page }) => {
    await setBoardReadiness({
      repositoryUrl: HANDOVER_REPOSITORY,
      workerEnabled: true,
      lockedByInstance: true,
    });
    await openAs(page, "admin");

    await expect(notice(page)).toHaveAttribute("data-reason", "runs-locked");
    await expect(notice(page)).toContainText("; you can lift the lock");
  });

  test("with everything in place, the rail says it is waiting for the member's machine", async ({
    page,
  }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    await seedMachine("git@github.com:e2e/handover-board.git");
    await openAs(page, "member");

    await expect(waiting(page)).toHaveText("Waiting for your machine to take it.");
    await expect(notice(page)).toHaveCount(0);
  });

  test("a ready board and no machine tells the member to connect one", async ({ page }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    await openAs(page, "member");

    await expect(notice(page)).toHaveAttribute("data-reason", "no-machine");
    await expect(notice(page)).toContainText("You have no machine connected");
    await expect(notice(page).getByRole("link", { name: "How to Connect One" })).toHaveAttribute(
      "href",
      "/settings/machines"
    );
    await expect(waiting(page)).toHaveCount(0);
  });

  // The machine connects while the task is open in another window; coming back shows it
  test("a machine connected while the task is open shows up when the window regains focus", async ({
    page,
  }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    await openAs(page, "member");
    await expect(notice(page)).toHaveAttribute("data-reason", "no-machine");

    await seedMachine("git@github.com:e2e/handover-board.git");
    const { readiness, reads } = await readAgain(page);
    expect(readiness).toMatchObject({ machine: "live" });

    await expect(waiting(page)).toHaveText("Waiting for your machine to take it.");
    // Reloading the whole task also reads /handover; the focus re-read is the only read made
    expect(reads).toEqual([`/api/projects/${PROJECT_KEY}/handover`]);
  });

  test("a paused machine is named as connected but not taking work", async ({ page }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    await seedMachine("git@github.com:e2e/handover-board.git", { command: "pause" });
    await openAs(page, "member");

    await expect(notice(page)).toHaveAttribute("data-reason", "machine-paused");
    await expect(notice(page)).toHaveText(
      "Nothing will run this yet. Your machine is connected but not taking work: an admin paused it. Resume it from the menubar app on that machine, or ask an admin to."
    );
    await expect(waiting(page)).toHaveCount(0);
  });

  test("a stopped machine is named as connected but not taking work", async ({ page }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    await seedMachine("git@github.com:e2e/handover-board.git", { command: "stop" });
    await openAs(page, "member");

    await expect(notice(page)).toHaveAttribute("data-reason", "machine-stopped");
    await expect(waiting(page)).toHaveCount(0);
  });

  // BP-777. A worker refusing its checkout of this board reports in every minute like a working
  // one, and the task used to say it was simply waiting for it.
  test("a machine that refuses its checkout of this board says why, in what to do", async ({ page }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    await seedMachine("git@github.com:e2e/handover-board.git", {
      bindingError: `${PROJECT_ID}: /private/tmp/handover-board is under the sensitive directory /private/tmp`,
    });
    const readiness = await openAs(page, "member");

    expect(readiness).toMatchObject({
      machine: "unbound",
      bindingError: "/private/tmp/handover-board is under the sensitive directory /private/tmp",
    });
    await expect(notice(page)).toHaveAttribute("data-reason", "machine-unbound");
    await expect(notice(page)).toHaveText(
      "Nothing will run this yet. Your machine is connected but not taking work for this board: its checkout is in /private/tmp, a directory the worker refuses to work in. Move the checkout somewhere else, such as your home folder, and update repos.json on that machine."
    );
    await expect(waiting(page)).toHaveCount(0);
  });

  test("the board's Workers settings list the refusing machine as unable to use its checkout", async ({
    page,
  }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    await seedMachine("git@github.com:e2e/handover-board.git", {
      bindingError: `${PROJECT_ID}: /private/tmp/handover-board is under the sensitive directory /private/tmp`,
    });
    await signIn(page, "admin");
    const fleet = page.waitForResponse((res) => res.url().endsWith("/api/admin/workers"));
    await page.goto(`/projects/${PROJECT_KEY}/settings?section=workers`);
    expect((await fleet).status()).toBe(200);

    const machine = page.getByTestId("offering-machine");
    await expect(machine).toHaveCount(1);
    await expect(machine.getByTestId("offering-machine-state")).toHaveText("cannot use its checkout");
    await expect(machine.getByTestId("offering-machine-error")).toHaveText(
      "Its checkout is in /private/tmp, a directory the worker refuses to work in. Move the checkout somewhere else, such as your home folder, and update repos.json on that machine."
    );
  });

  test("a machine refusing another board's checkout is still waited for here", async ({ page }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    await seedMachine("git@github.com:e2e/handover-board.git", {
      bindingError: "e2e0000000000000000000ff: /private/tmp/other is under the sensitive directory /private/tmp",
    });
    await openAs(page, "member");

    await expect(waiting(page)).toHaveText("Waiting for your machine to take it.");
    await expect(notice(page)).toHaveCount(0);
  });

  // Only a check that stops the claim counts; another failed check may be another project's checkout
  test("a failed sandbox check is a reason, and any other failed check is not", async ({ page }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    await seedMachine("git@github.com:e2e/handover-board.git", {
      failingChecks: ["checkout quarantined"],
    });
    await openAs(page, "member");
    await expect(waiting(page)).toHaveText("Waiting for your machine to take it.");
  });

  test("a failed sandbox check says the machine is not taking work", async ({ page }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    await seedMachine("git@github.com:e2e/handover-board.git", { failingChecks: ["sandbox"] });
    await openAs(page, "member");

    await expect(notice(page)).toHaveAttribute("data-reason", "machine-failing");
    await expect(notice(page)).toContainText("a check it needs is failing");
  });

  // No advice about the board could make it run, so none is listed beside it
  test("a task machines have given up on says so, alone, not that it is waiting", async ({ page }) => {
    await spendAttempts(MEMBER_HANDOVER_TASK_ID, 3);
    await openAs(page, "member");

    await expect(notice(page)).toHaveAttribute("data-reason", "attempts-exhausted");
    await expect(waiting(page)).toHaveCount(0);
  });

  // Switched on in Settings in another tab; coming back shows it without reopening the task
  test("runs switched on elsewhere show up when the window regains focus", async ({ page }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: false });
    await seedMachine("git@github.com:e2e/handover-board.git");
    await openAs(page, "member");
    await expect(notice(page)).toHaveAttribute("data-reason", "runs-off");

    await setBoardReadiness({ workerEnabled: true });
    const { readiness, reads } = await readAgain(page);
    expect(readiness).toMatchObject({ workerEnabled: true });

    await expect(waiting(page)).toHaveText("Waiting for your machine to take it.");
    expect(reads).toEqual([`/api/projects/${PROJECT_KEY}/handover`]);
  });

  test("a locked board switched off names the lock first, and the owners' switch after it", async ({
    page,
  }) => {
    await setBoardReadiness({
      repositoryUrl: HANDOVER_REPOSITORY,
      workerEnabled: false,
      lockedByInstance: true,
    });
    await seedMachine("git@github.com:e2e/handover-board.git");
    await openAs(page, "member");

    await expect(notice(page)).toHaveAttribute("data-reason", "runs-locked runs-off");
    await expect(problems(page).nth(1)).toHaveText(
      "Agent runs are also off; once the lock is lifted, the board's owner can switch them on in Project settings → Workers."
    );
  });

  test("a task waiting on an unfinished blocker is not said to be waiting for a machine", async ({
    page,
  }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    await seedMachine("git@github.com:e2e/handover-board.git");
    await blockTask(MEMBER_HANDOVER_TASK_ID, MEMBER_BACKLOG_TASK_ID);
    await openAs(page, "member");

    await expect(notice(page)).toHaveAttribute("data-reason", "blocked");
    await expect(notice(page)).toContainText(
      `It waits on an unfinished blocker, ${PROJECT_KEY}-${MEMBER_BACKLOG_TASK_NUMBER}`
    );
    await expect(waiting(page)).toHaveCount(0);
  });

  // BP-762. A pause made at the machine goes through its local socket and reached the board as
  // "waiting for your machine"; the heartbeat now says it, and who made it
  test("a pause made at the machine itself is named as such, and a resume there clears it", async ({
    page,
    request,
  }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    await seedMachine("git@github.com:e2e/handover-board.git");
    await machineSays(request, { halt: { paused: true, by: "machine", command: "pause" } });
    await openAs(page, "member");

    await expect(notice(page)).toHaveAttribute("data-reason", "machine-paused");
    await expect(notice(page)).toHaveText(
      "Nothing will run this yet. Your machine is connected but not taking work: it was paused on the machine itself. Resume it from the menubar app there."
    );

    await machineSays(request, { halt: { paused: false, by: null, command: null } });
    const { readiness, reads } = await readAgain(page);
    expect(readiness).toMatchObject({ machine: "live" });

    await expect(waiting(page)).toHaveText("Waiting for your machine to take it.");
    await expect(notice(page)).toHaveCount(0);
    expect(reads).toEqual([`/api/projects/${PROJECT_KEY}/handover`]);
  });

  test("a board pause the machine has since resumed reads as waiting for it, not as paused", async ({
    page,
    request,
  }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    await seedMachine("git@github.com:e2e/handover-board.git", { command: "pause" });
    await machineSays(request, { halt: { paused: false, by: null, command: null } });
    await openAs(page, "member");

    await expect(waiting(page)).toHaveText("Waiting for your machine to take it.");
    await expect(notice(page)).toHaveCount(0);
  });

  test("a machine an admin switched off says so, and not that it should be checked", async ({
    page,
  }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    // Switched off, it is refused its heartbeat, so it has also gone quiet
    await seedMachine("git@github.com:e2e/handover-board.git", {
      enabled: false,
      seenAgoMs: 10 * 60 * 1000,
    });
    await openAs(page, "member");

    await expect(notice(page)).toHaveAttribute("data-reason", "machine-disabled");
    await expect(notice(page)).toHaveText(
      "Nothing will run this yet. An admin switched your machine off, so it takes no work, and only an admin can switch it back on."
    );
    await expect(notice(page).getByRole("link", { name: "Check it is running" })).toHaveCount(0);
  });

  test("a machine that stopped reporting in is named as such", async ({ page }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    await seedMachine("git@github.com:e2e/handover-board.git", { seenAgoMs: 10 * 60 * 1000 });
    await openAs(page, "member");

    await expect(notice(page)).toHaveAttribute("data-reason", "machine-stale");
  });

  // Somebody else's machine is never read: the admin has none, and still sees the member's task
  // waiting on the member's machine rather than "you have no machine connected"
  test("anyone else reading the task sees it waiting on the assignee's machine", async ({ page }) => {
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    await openAs(page, "admin");

    await expect(waiting(page)).toHaveText("Waiting for E2E Member's machine.");
    await expect(notice(page)).toHaveCount(0);
  });
});

// A machine has had its chance at a finished task; "nothing will run this yet" would be nonsense
test("a finished task on an unready board says nothing about running", async ({ page }) => {
  await setTaskStatus(MEMBER_HANDOVER_TASK_ID, "done");
  await openAs(page, "member");

  await expect(page.getByRole("complementary").getByRole("combobox", { name: "Agent" })).toBeVisible();
  await expect(notice(page)).toHaveCount(0);
  await expect(waiting(page)).toHaveCount(0);
});

test("every missing requirement is listed at once, the task's and the board's", async ({ page }) => {
  await openAs(page, "member", MEMBER_BACKLOG_TASK_NUMBER);

  await expect(notice(page)).toHaveAttribute(
    "data-reason",
    "not-approved-yet unassigned no-repository"
  );
  await expect(notice(page)).toContainText("Nothing will run this yet:");
  await expect(problems(page)).toHaveCount(3);
});

test.describe("the agent picker", () => {
  test("shows each agent's description and marks the one that merges", async ({ page }) => {
    await openAs(page, "member");
    await page.getByRole("combobox", { name: "Agent" }).click();

    const merging = page.getByRole("option", { name: MERGING_AGENT_NAME });
    const pushing = page.getByRole("option", { name: PROJECT_AGENT_NAME, exact: true });
    await expect(merging).toContainText(MERGING_AGENT_DESCRIPTION);
    await expect(merging.getByTestId("option-marker")).toHaveText("Merges without a person");
    await expect(pushing).toContainText(PROJECT_AGENT_DESCRIPTION);
    await expect(pushing.getByTestId("option-marker")).toHaveCount(0);
    await expect(merging).toHaveAccessibleName(`${MERGING_AGENT_NAME} Merges without a person`);
    await expect(merging).toHaveAccessibleDescription(MERGING_AGENT_DESCRIPTION);
    await expect(pushing).toHaveAccessibleName(PROJECT_AGENT_NAME);
  });

  test("still chooses an agent by keyboard, and saves it", async ({ page }) => {
    await openAs(page, "member");
    const trigger = page.getByRole("combobox", { name: "Agent" });
    await trigger.focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("listbox", { name: "Agent" })).toBeVisible();

    const names = await page
      .getByRole("option")
      .evaluateAll((els) =>
        els.map((el) => {
          const label = el.getAttribute("aria-labelledby")?.split(" ")[0];
          return (label ? document.getElementById(label)?.textContent : el.textContent) ?? "";
        })
      );
    const steps = names.indexOf(MERGING_AGENT_NAME) - names.indexOf(PROJECT_AGENT_NAME);
    expect(steps).not.toBe(0);
    const saved = page.waitForResponse(
      (res) => res.request().method() === "PUT" && res.url().includes("/tasks/")
    );
    for (let i = 0; i < Math.abs(steps); i++) {
      await page.keyboard.press(steps > 0 ? "ArrowDown" : "ArrowUp");
    }
    await page.keyboard.press("Enter");
    expect((await saved).ok()).toBe(true);
    await expect(trigger).toContainText(MERGING_AGENT_NAME);
    // Chosen, the marker stays in view on the closed field
    await expect(trigger.getByTestId("agent-marker")).toHaveText("Merges without a person");
  });

  test("the hand-over rules open beside the field and link to the docs", async ({ page }) => {
    await openAs(page, "member");
    const rules = page.getByRole("complementary").getByTestId("handover-rules");
    await expect(rules.getByRole("listitem").first()).toBeHidden();

    await rules.getByText("How Handing Work to an Agent Works").click();
    await expect(rules.getByRole("listitem")).toHaveCount(3);
    await expect(rules.getByRole("link", { name: "Read More About Execution Workers" })).toHaveAttribute(
      "href",
      "https://board-planner.com/docs/ai/execution-workers/"
    );
  });
});

// BP-1094. The claim skips a task whose agent needs a coding CLI the machine cannot run, and says
// nothing; the member's own task screen has to name the CLI and what to do about it.
test.describe("an agent whose review runs on Codex", () => {
  test.beforeEach(async () => {
    await seedCodexHandover();
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    await seedMachine("git@github.com:e2e/handover-board.git");
  });

  test("on a machine that runs only Claude Code says so, and clears once the machine reports Codex", async ({
    page,
    request,
  }) => {
    await machineSays(request, {}, "gate-commands,multi-repository,agent-claude");
    const readiness = await openAs(page, "member");
    expect(readiness.agentsOutOfReach).toEqual([{ agent: expect.any(String), lacks: ["codex"] }]);

    await expect(page.getByRole("complementary").getByText(CODEX_HANDOVER_AGENT_NAME).first()).toBeVisible();
    await expect(notice(page)).toHaveAttribute("data-reason", "machine-lacks-cli");
    await expect(notice(page)).toHaveText(
      "Nothing will run this yet. This task's agent runs on Codex, and none of your machines can run it. Sign in on one of them (codex login) and restart its worker, or choose another agent."
    );
    await expect(waiting(page)).toHaveCount(0);

    await machineSays(request, {}, "gate-commands,multi-repository,agent-claude,agent-codex");
    const again = await readAgain(page);
    expect(again.readiness).not.toHaveProperty("agentsOutOfReach");
    await expect(waiting(page)).toHaveText("Waiting for your machine to take it.", { timeout: 1_000 });
    await expect(notice(page)).toHaveCount(0);
  });

  test("anyone else reading the task is not told about the member's machines", async ({ page, request }) => {
    await machineSays(request, {}, "gate-commands,multi-repository,agent-claude");
    await openAs(page, "admin");

    await expect(page.getByRole("complementary").getByText(CODEX_HANDOVER_AGENT_NAME).first()).toBeVisible();
    await expect(page.getByText(/none of your machines/)).toHaveCount(0);
  });
});

// BP-1165. A live machine whose checkout of the board cannot run the build gate takes the board's
// other tasks and steps over this one; the member's own task screen has to say why, in the
// machine's words, and say nothing once the checkout can run it.
test.describe("an agent with a build gate", () => {
  const CAPABILITIES = "gate-commands,multi-repository,agent-claude";
  const REFUSED = "no package-lock.json or build script";
  const SAYS =
    "Nothing will run this yet. This task's agent has a build or test gate, and your machines take no task with one from this board: no package-lock.json or build script. Fix that, or compose an agent without those gates in Agents.";

  test.beforeEach(async () => {
    await seedBuildGateHandover();
    await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
    await seedMachine("git@github.com:e2e/handover-board.git");
  });

  test("on a machine whose checkout cannot run it names the reason, and clears once the checkout can", async ({
    page,
    request,
  }) => {
    await machineSays(request, { gatesRefused: [{ project: String(PROJECT_ID), reason: REFUSED }] }, CAPABILITIES);
    const readiness = await openAs(page, "member");
    expect(readiness.machine).toBe("live");
    expect(readiness.gatesOutOfReach).toEqual({ agents: [String(BUILD_GATE_HANDOVER_AGENT_ID)], reason: REFUSED });

    await expect(page.getByRole("complementary").getByText(BUILD_GATE_HANDOVER_AGENT_NAME).first()).toBeVisible();
    await expect(notice(page)).toHaveAttribute("data-reason", "machine-refuses-gates");
    await expect(notice(page)).toHaveText(SAYS);
    await expect(waiting(page)).toHaveCount(0);

    await machineSays(request, { gatesRefused: [] }, CAPABILITIES);
    const again = await readAgain(page);
    expect(again.readiness).not.toHaveProperty("gatesOutOfReach");
    await expect(waiting(page)).toHaveText("Waiting for your machine to take it.", { timeout: 1_000 });
    await expect(notice(page)).toHaveCount(0);
  });

  test("a machine that refuses another board's gates says nothing extra here", async ({ page, request }) => {
    await machineSays(request, { gatesRefused: [{ project: "69a52e3b399b27d3cbb2c5a6", reason: "no build script" }] }, CAPABILITIES);
    const readiness = await openAs(page, "member");

    expect(readiness).not.toHaveProperty("gatesOutOfReach");
    await expect(waiting(page)).toHaveText("Waiting for your machine to take it.");
    await expect(notice(page)).toHaveCount(0);
  });

  // The admin's own machine refuses too, so the answer names the agent: only the rail's own rule
  // (the assignee is told about their machines) keeps it off somebody else's screen
  test("anyone else reading the task is not told, even about their own machine", async ({ page }) => {
    await seedMachine("git@github.com:e2e/handover-board.git", { owner: ADMIN_ID, gatesRefused: [{ project: PROJECT_ID, reason: REFUSED }] });
    const readiness = await openAs(page, "admin");
    expect(readiness.gatesOutOfReach).toEqual({ agents: [String(BUILD_GATE_HANDOVER_AGENT_ID)], reason: REFUSED });

    await expect(page.getByRole("complementary").getByText(BUILD_GATE_HANDOVER_AGENT_NAME).first()).toBeVisible();
    await expect(page.getByText(/take no task with one/)).toHaveCount(0);
  });
});

// BP-1192. One machine has Codex and its checkout refuses the gate, the other runs the gate and has
// no Codex. Each reason alone names no agent, so the rail said the task was waiting for a machine.
test("an agent each of the member's two machines refuses for a reason of its own says both", async ({ page, request }) => {
  const REFUSED = "no package-lock.json or build script";
  const BOTH = ["gate-commands", "multi-repository", "agent-claude", "agent-codex"];
  await seedGatedCodexHandover();
  await setBoardReadiness({ repositoryUrl: HANDOVER_REPOSITORY, workerEnabled: true });
  await seedMachine("git@github.com:e2e/handover-board.git", {
    capabilities: BOTH,
    gatesRefused: [{ project: PROJECT_ID, reason: REFUSED }],
  });
  await seedMachine("git@github.com:e2e/handover-board.git", {
    beside: true,
    capabilities: BOTH.filter((capability) => capability !== "agent-codex"),
  });

  const readiness = await openAs(page, "member");
  expect(readiness.machine).toBe("live");
  expect(readiness.splitOutOfReach).toEqual([{ agent: String(BUILD_GATE_HANDOVER_AGENT_ID), lacks: ["codex"], reason: REFUSED }]);
  await expect(notice(page)).toHaveAttribute("data-reason", "machines-split");
  await expect(notice(page)).toHaveText(
    `Nothing will run this yet. This task's agent runs on Codex and has a build or test gate, and none of your machines can do both. Where Codex can run, this board's checkout refuses those gates: ${REFUSED}. Fix that, or sign in to Codex on another machine (codex login) and restart its worker, or choose another agent.`
  );
  await expect(waiting(page)).toHaveCount(0);

  await machineSays(request, { gatesRefused: [] }, BOTH.join(","));
  const again = await readAgain(page);
  expect(again.readiness).not.toHaveProperty("splitOutOfReach");
  await expect(waiting(page)).toHaveText("Waiting for your machine to take it.", { timeout: 1_000 });
  await expect(notice(page)).toHaveCount(0);
});
