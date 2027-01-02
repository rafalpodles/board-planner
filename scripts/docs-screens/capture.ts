/**
 * Takes every screenshot the documentation site shows, from the demo instance demo.ts sets up, at
 * the size and scale the pages were laid out for. Names are the files under the site's
 * public/screens; pass some to take only those.
 *
 *   BASE_URL=http://localhost:3000 OUT_DIR=../board-planner-site/public/screens DEMO_PASSWORD=<same> \
 *     npx tsx scripts/docs-screens/capture.ts [name ...]
 *
 * BROWSER_CHANNEL=chrome uses the installed Chrome in place of Playwright's own browser.
 */

import { chromium, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const BASE = process.env.BASE_URL ?? "http://localhost:3000";
const OUT = process.env.OUT_DIR;
const PASSWORD = process.env.DEMO_PASSWORD;

const DESKTOP = { width: 1440, height: 900 };
const TALL = { width: 1440, height: 1000 };
const WIDE = { width: 1760, height: 950 };
const PHONE = { width: 390, height: 844 };
const PANE = { width: 780, height: 1200 };
const NARROW_PANE = { width: 390, height: 1200 };

interface Scenario {
  viewport: { width: number; height: number };
  dark?: boolean;
  signedOut?: boolean;
  // A check that has to hold at the moment of the shot rather than before it
  run: (page: Page) => Promise<void | (() => void)>;
  // Only this part of the page, for something shown inside another client
  part?: (page: Page) => Locator;
}

let projects: Record<string, string> | null = null;

async function projectId(page: Page, key: string): Promise<string> {
  if (!projects) {
    const list: { key: string; _id: string }[] = await (await page.context().request.get(`${BASE}/api/projects`)).json();
    projects = Object.fromEntries(list.map((p) => [p.key, p._id]));
  }
  return projects[key];
}

async function taskId(page: Page, key: string, taskNumber: number): Promise<string> {
  const response = await page.context().request.get(`${BASE}/api/projects/${await projectId(page, key)}/tasks`);
  const body = await response.json();
  const tasks: { _id: string; taskNumber: number }[] = Array.isArray(body) ? body : body.tasks;
  return tasks.find((task) => task.taskNumber === taskNumber)!._id;
}

// Never "networkidle": a board keeps its live stream open, so its network does not go idle
async function settle(page: Page): Promise<void> {
  await page.waitForFunction(
    () =>
      // The settings keep every section in the page, so one that is not on the screen may be loading still
      ![...document.querySelectorAll('[data-testid="spinner"], p, span')].some(
        (element) => (element.matches('[data-testid="spinner"]') || element.textContent === "Loading…") && element.checkVisibility()
      ) &&
      [...document.images].every((image) => image.complete || image.loading === "lazy")
  );
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(500);
}

// Each part of the sidebar is a request of its own, and every wide picture shows them all
async function sidebar(page: Page): Promise<void> {
  if (page.viewportSize()!.width < DESKTOP.width) return;
  await page.getByRole("link", { name: /^Notifications/ }).filter({ hasText: /\d/ }).waitFor();
  await page.getByTestId("fleet-panel").getByText("Alex's MacBook Pro").waitFor();
  await page.getByText("Free plan").waitFor();
  if (/^\/projects\/[0-9a-f]{24}/.test(new URL(page.url()).pathname)) {
    await page.getByRole("button", { name: /^Setup Guide/ }).waitFor();
  }
}

// `shows` is what the picture is of: text of the page that is there only once its data is
async function open(page: Page, path: string, ...shows: string[]): Promise<void> {
  await page.goto(`${BASE}${path}`);
  for (const text of shows) await page.locator("main").getByText(text).first().waitFor();
  await sidebar(page);
  await settle(page);
}

async function login(page: Page): Promise<void> {
  await page.goto(`${BASE}/login`);
  await page.getByRole("button", { name: "Sign In", exact: true }).waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(500);
}

// The wizard on its first step with something typed, so the key suggestion is on the screen
async function newProject(page: Page): Promise<void> {
  await open(page, "/projects/new?by=hand", "Project Name");
  await page.getByLabel("Project Name").fill("Mobile Companion");
  await page.getByLabel("Description").fill("The companion app for engineers in the field.");
  await page.getByLabel("Project Key").waitFor();
  await settle(page);
}

// Step four, with the people search open
async function newProjectAccess(page: Page): Promise<void> {
  await newProject(page);
  await page.getByRole("button", { name: /^Next: Workflow/ }).click();
  await page.getByRole("button", { name: /^Next: Task Fields/ }).click();
  await page.getByRole("button", { name: /^Next: Automation/ }).click();
  await page.getByLabel("Repository URL").fill("https://github.com/acme/mobile-companion");
  await page.getByLabel("Who can use this board").fill("ma");
  await page.getByRole("option").first().waitFor();
  await settle(page);
}

async function board(page: Page): Promise<void> {
  await open(page, `/projects/${await projectId(page, "ORB")}`, "Usage-based invoice preview");
}

async function taskOverBoard(page: Page): Promise<void> {
  await board(page);
  await page.getByText("Usage-based invoice preview").first().click();
  await page.getByRole("dialog").getByText("Acceptance criteria").first().waitFor();
  await settle(page);
}

async function newTask(page: Page): Promise<void> {
  await board(page);
  await page.getByRole("button", { name: "New Task" }).first().click();
  await page.getByRole("dialog", { name: "New Task" }).waitFor();
  await settle(page);
}

// The MCP transport answers JSON or one SSE frame
async function mcp(page: Page, token: string, method: string, params: object): Promise<Record<string, unknown>> {
  const response = await page.context().request.post(`${BASE}/api/mcp`, {
    headers: { Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
    data: { jsonrpc: "2.0", id: 1, method, params },
  });
  const body = await response.text();
  const message = JSON.parse(body.match(/^data:(.*)$/m)?.[1] ?? body);
  if (!message.result) throw new Error(`${method} answered ${response.status()}: ${body.slice(0, 200)}`);
  return message.result;
}

// What an MCP client does with a tool that has a view: it reads the view, puts it in a sandboxed
// frame and hands it the tool's result. The token lives as long as the shot.
const widget = (tool: string, args: object) => async (page: Page) => {
  await open(page, "/my-tasks", "Invoice PDF renders blank on Safari");
  const minted = await page.evaluate(async () => {
    const response = await fetch("/api/tokens", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "docs-screens" }),
    });
    return response.json();
  });
  try {
    await mcp(page, minted.token, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "docs-screens", version: "1" },
    });
    const listed = (await mcp(page, minted.token, "tools/list", {})).tools as {
      name: string;
      _meta?: { ui?: { resourceUri?: string } };
    }[];
    const uri = listed.find((entry) => entry.name === tool)?._meta?.ui?.resourceUri;
    const view = (await mcp(page, minted.token, "resources/read", { uri })).contents as { text: string }[];
    const result = await mcp(page, minted.token, "tools/call", { name: tool, arguments: args });
    const theme = (await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches)) ? "dark" : "light";
    await page.goto("about:blank");
    await page.exposeFunction("callTool", (params: object) => mcp(page, minted.token, "tools/call", params));
    // tsx wraps every named function in a helper the page does not have
    await page.evaluate("var __name = (fn) => fn");
    await page.evaluate(
      ({ html, args, result, theme }) => {
        document.body.style.margin = "0";
        const frame = document.createElement("iframe");
        frame.style.cssText = "width:100%;height:1200px;border:0;display:block";
        // Without allow-same-origin Chrome isolates the frame and lays it out at half its width
        frame.sandbox.add("allow-scripts", "allow-same-origin");
        const send = (message: object) => frame.contentWindow!.postMessage({ jsonrpc: "2.0", ...message }, "*");
        const { callTool } = window as unknown as { callTool: (params: object) => Promise<object> };
        addEventListener("message", async ({ source, data }) => {
          if (source !== frame.contentWindow) return;
          if (data.method === "ui/notifications/initialized") {
            send({ method: "ui/notifications/tool-input", params: { arguments: args } });
            send({ method: "ui/notifications/tool-result", params: result });
          } else if (data.method === "ui/initialize") {
            send({
              id: data.id,
              result: {
                protocolVersion: "2026-01-26",
                hostInfo: { name: "docs-screens", version: "1" },
                hostCapabilities: { serverTools: {}, openLinks: {} },
                hostContext: { theme, displayMode: "inline" },
              },
            });
          } else if (data.method === "tools/call") {
            send({ id: data.id, result: await callTool(data.params) });
          } else if (data.id != null) send({ id: data.id, result: {} });
        });
        frame.srcdoc = html;
        document.body.append(frame);
      },
      { html: view[0].text, args, result, theme }
    );
    await page.frameLocator("iframe").locator('main[aria-busy="false"]').waitFor();
    await page.waitForTimeout(500);
    const refusal = page.frameLocator("iframe").getByRole("alert");
    if (await refusal.count()) throw new Error(`the ${tool} view shows: ${await refusal.innerText()}`);
  } finally {
    const deleted = await page
      .context()
      .request.delete(`${BASE}/api/tokens`, { headers: { Origin: BASE }, data: { id: minted._id } });
    if (!deleted.ok()) throw new Error(`the docs-screens token was not deleted: ${deleted.status()}`);
  }
};
const widgetRoot = (page: Page) => page.frameLocator("iframe").locator("#root");

const ofProject = (path: string, ...shows: string[]) => async (page: Page) =>
  open(page, `/projects/${await projectId(page, "ORB")}/${path}`, ...shows);
const projectSettings = (section: string, ...shows: string[]) => ofProject(`settings?section=${section}`, ...shows);
const accountSettings = (section: string, ...shows: string[]) => async (page: Page) =>
  open(page, `/settings/${section}`, ...shows);

// The demo machine goes stale five minutes after `demo.ts ready`, so the two screens that show it
// come first, and refuse to capture it stale rather than documenting a fault
async function machineIsLive(page: Page): Promise<void> {
  if (await page.getByText(/^(stale|not reporting)$/i).count()) {
    throw new Error("the demo machine has gone stale: run demo.ts ready again");
  }
}

// Notifications after the other pages, in case reading it ever starts clearing the badge they show
const SCENARIOS: Record<string, Scenario> = {
  "settings-workers": {
    viewport: DESKTOP,
    run: async (page) => {
      await projectSettings("workers", "Autonomous Workers", "Alex's MacBook Pro")(page);
      await machineIsLive(page);
    },
  },
  // Wide, like the list view. BP-642 pinned the controls to the right edge, so at 1440 they are on
  // the screen — but the table is 995px against an 882px scrollport there, and the header caught
  // half-drawn under the pinned column is Preflight's. Measured, at 1440 and again after BP-693
  // narrowed the column: a documentation screenshot reads that as a rendering fault rather than as
  // a table that scrolls. At 1760 the whole table fits, headers and all.
  "admin-workers": {
    viewport: WIDE,
    run: async (page) => {
      await accountSettings("workers", "Worker Fleet", "Alex's MacBook Pro")(page);
      await machineIsLive(page);
    },
  },
  login: { viewport: DESKTOP, signedOut: true, run: login },
  "new-project": { viewport: DESKTOP, run: newProject },
  "new-project-access": { viewport: DESKTOP, run: newProjectAccess },
  "board-kanban": { viewport: DESKTOP, run: board },
  "board-dark": { viewport: DESKTOP, dark: true, run: board },
  "board-mobile": { viewport: PHONE, run: board },
  "board-new-task": { viewport: DESKTOP, run: newTask },
  "board-context-menu": {
    viewport: DESKTOP,
    run: async (page) => {
      await board(page);
      await page.getByText("Invoice PDF renders blank on Safari").first().click({ button: "right" });
      await page.getByRole("menu").waitFor();
      await settle(page);
    },
  },
  "board-filters-open": {
    viewport: DESKTOP,
    run: async (page) => {
      await board(page);
      await page.getByRole("button", { name: /^Filters/ }).click();
      await page.getByText("Assignee").first().waitFor();
      await settle(page);
    },
  },
  "board-list-view-wide": {
    viewport: WIDE,
    run: async (page) => {
      await board(page);
      await page.getByRole("button", { name: "List", exact: true }).click();
      await page.locator("tr", { hasText: "Usage-based invoice preview" }).waitFor();
      await settle(page);
    },
  },
  "command-palette": {
    viewport: DESKTOP,
    run: async (page) => {
      await board(page);
      await page.keyboard.press("ControlOrMeta+k");
      await page.keyboard.type("invoice");
      await page.getByRole("dialog").getByText("Invoice PDF renders blank on Safari").waitFor();
      await settle(page);
    },
  },
  search: {
    viewport: DESKTOP,
    run: async (page) => {
      await open(page, "/search?q=invoice", "Invoice PDF renders blank on Safari");
    },
  },
  "task-detail": { viewport: DESKTOP, run: taskOverBoard },
  "task-detail-dark": { viewport: DESKTOP, dark: true, run: taskOverBoard },
  "task-detail-mobile": {
    viewport: PHONE,
    run: async (page) => ofProject(`tasks/${await taskId(page, "ORB", 1)}`, "Acceptance criteria")(page),
  },
  "task-comments": {
    viewport: DESKTOP,
    run: async (page) => {
      await taskOverBoard(page);
      await page.getByRole("tab", { name: /^Comments/ }).evaluate((tab) => tab.scrollIntoView({ block: "start" }));
      await settle(page);
    },
  },
  "task-form": { viewport: TALL, run: newTask },
  "task-form-ai-insights": {
    viewport: TALL,
    run: async (page) => {
      await newTask(page);
      await page.getByPlaceholder(/Describe what you need/).fill("Let customers export their invoice history as a CSV");
      await page.getByRole("button", { name: "Generate" }).click();
      await page.getByText(/Possible duplicate/).waitFor();
      await settle(page);
    },
  },
  "task-reference-suggestions": {
    viewport: DESKTOP,
    run: async (page) => {
      // The editor saves what is typed into it, 700 ms after the last key. Held unanswered, nothing
      // reaches the database and nothing refreshes the page; an answered save would reload the task
      // and clear the text. A save before the shot means this machine typed too slowly.
      let saved = false;
      await page.context().route("**/api/**", (route) => {
        if (route.request().method() === "GET") return route.continue();
        saved = true;
      });
      await ofProject(`tasks/${await taskId(page, "ORB", 11)}`, "Show remaining trial days in the top bar")(page);
      await page.getByRole("button", { name: "Edit", exact: true }).first().click();
      // The title is a textarea too, and it comes first
      await page.getByPlaceholder(/Markdown supported/).click();
      await page.keyboard.type("Blocked by ORB-1");
      await page.getByRole("option").first().waitFor();
      await page.waitForTimeout(250);
      const unsaved = () => {
        if (saved) throw new Error("the editor saved before the screenshot; run it again");
      };
      unsaved();
      return unsaved;
    },
  },
  dashboard: { viewport: DESKTOP, run: ofProject("dashboard", "Created vs Completed") },
  sprints: { viewport: DESKTOP, run: ofProject("sprints", "Sprint 15 — Reporting", "Usage-based invoice preview") },
  "my-tasks": { viewport: DESKTOP, run: (page) => open(page, "/my-tasks", "Switch tax calculation", "Invoice PDF renders blank") },
  "pm-chat": { viewport: DESKTOP, run: ofProject("pm", "Added four criteria to") },
  "settings-general": { viewport: DESKTOP, run: projectSettings("general", "Who Can Use This Board", "Maya Chen") },
  "settings-board": { viewport: DESKTOP, run: projectSettings("board", "Drag to reorder") },
  "settings-fields": { viewport: DESKTOP, run: projectSettings("fields", "Difficulty") },
  "settings-integrations": { viewport: DESKTOP, run: projectSettings("integrations", "Where the Code Lives") },
  "settings-pm": { viewport: DESKTOP, run: projectSettings("pm", "What the Agent Knows") },
  "settings-audit": { viewport: DESKTOP, run: projectSettings("audit", "Bug report") },
  "admin-instance": { viewport: DESKTOP, run: accountSettings("profile", "Your Data") },
  "account-preferences": { viewport: DESKTOP, run: accountSettings("preferences", "Collapse Empty Columns") },
  "admin-tokens": { viewport: DESKTOP, run: accountSettings("tokens", "Connected Apps (OAuth)") },
  "admin-users": { viewport: DESKTOP, run: accountSettings("users", "Maya Chen") },
  "admin-agents": { viewport: DESKTOP, run: accountSettings("agents", "Agent per Project") },
  notifications: { viewport: DESKTOP, run: (page) => open(page, "/notifications", "sam mentioned you in ORB-1") },
  "mcp-app-task-card": { viewport: PANE, run: widget("get_task", { taskKey: "ORB-1" }), part: widgetRoot },
  "mcp-app-task-card-phone-dark": {
    viewport: NARROW_PANE,
    dark: true,
    run: widget("get_task", { taskKey: "ORB-1" }),
    part: widgetRoot,
  },
  "mcp-app-task-list": { viewport: PANE, run: widget("list_tasks", { project: "ATL" }), part: widgetRoot },
  "mcp-app-project-stats": { viewport: PANE, run: widget("get_project_stats", { project: "ORB" }), part: widgetRoot },
};

async function signIn(context: BrowserContext): Promise<void> {
  const page = await context.newPage();
  await page.goto(`${BASE}/login`);
  await page.getByLabel("Username").fill("alex");
  await page.getByLabel("Password").fill(PASSWORD!);
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
  await page.close();
}

async function main(): Promise<void> {
  if (!OUT || !PASSWORD) throw new Error("Set OUT_DIR and DEMO_PASSWORD");
  const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(SCENARIOS);
  const unknown = names.filter((name) => !SCENARIOS[name]);
  if (unknown.length) throw new Error(`No screenshot named ${unknown.join(", ")}`);

  mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL });
  const failed: string[] = [];
  try {
    for (const name of names) {
      const scenario = SCENARIOS[name];
      const phone = scenario.viewport === PHONE;
      const context = await browser.newContext({
        viewport: scenario.viewport,
        deviceScaleFactor: 2,
        colorScheme: scenario.dark ? "dark" : "light",
        // A running build's badge pulses, and a frame taken mid-pulse shows it faded
        reducedMotion: "reduce",
        locale: "en-GB",
        timezoneId: "Europe/Warsaw",
        isMobile: phone,
        hasTouch: phone,
      });
      const page = await context.newPage();
      try {
        if (!scenario.signedOut) await signIn(context);
        const stillTrue = await scenario.run(page);
        await (scenario.part?.(page) ?? page).screenshot({ path: join(OUT, `${name}.png`) });
        stillTrue?.();
        console.log(`captured ${name}`);
      } catch (error) {
        failed.push(name);
        const evidence = join(tmpdir(), `docs-screens-failed-${name}.png`);
        await page.screenshot({ path: evidence }).catch(() => undefined);
        console.error(`FAILED ${name}: ${(error as Error).message.split("\n")[0]} (screen at ${evidence})`);
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }
  if (failed.length) throw new Error(`Not captured: ${failed.join(" ")}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
