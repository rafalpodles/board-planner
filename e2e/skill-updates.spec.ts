import { test, expect, type Locator, type Page } from "@playwright/test";
import { GITHUB_STUB_URL } from "../playwright.config";
import { ADMIN_AUTH, SAME_ORIGIN } from "./api";
import { cutOffAtTheRight, expectNoHorizontalPageScroll } from "./reachable";
import { seed } from "./seed";
import { signIn } from "./session";

/**
 * BP-1264. An admin asks whether the skills from GitHub have changed there, reads the difference and
 * takes it, or brings the previous version back. GitHub is `e2e/github-stub.mjs`.
 */

const API = "/api/skills";
const REPOSITORY = "acme/skills";
const ADDRESS = `https://github.com/${REPOSITORY}`;
const OLD = "1".repeat(40);
const NEW = "2".repeat(40);
const NEWER = "3".repeat(40);
const HOSTILE = '<img src=x onerror="document.title=1">';
const md = (name: string, body: string) => `---\nname: ${name}\ndescription: Does ${name}\n---\n\n${body}\n`;

const BEFORE: Record<string, string> = {
  "skills/review/SKILL.md": md("review", "Read it twice."),
  "skills/review/old.md": "Old notes.",
  "skills/notes/SKILL.md": md("notes", "Write it down."),
};
const AFTER: Record<string, string> = {
  "README.md": "Another commit, for nobody's skill.",
  "skills/review/SKILL.md": md("review", `Read it once. ${HOSTILE}`),
  "skills/review/new.md": "New notes.",
  "skills/review/collect.sh": "echo",
  "skills/review/logo.png": "x",
  "skills/notes/SKILL.md": BEFORE["skills/notes/SKILL.md"],
  "skills/notes/logo.png": "x",
};

test.beforeEach(seed);
test.afterEach(({ request }) => request.post(`${GITHUB_STUB_URL}/reset`));

const button = (within: Page | Locator, name: string) => within.getByRole("button", { name, exact: true });
const control = (page: Page, at: string, more: Record<string, unknown> = {}) =>
  page.request.post(`${GITHUB_STUB_URL}/control`, {
    data: { repository: REPOSITORY, source: { branches: { main: at }, commits: { [OLD]: BEFORE, [NEW]: AFTER, [NEWER]: { "README.md": "Empty." } }, ...more } },
  });
const asked = async (page: Page) => (await (await page.request.get(`${GITHUB_STUB_URL}/asked`)).json()) as unknown[];
const library = async (page: Page) =>
  (await (await page.request.get(API)).json()) as { _id: string; name: string; revision: number; source: Record<string, string> }[];
const textOf = async (page: Page, name: string) => {
  const id = (await library(page)).find((skill) => skill.name === name)?._id;
  const { files } = (await (await page.request.get(`${API}/${id}`)).json()) as { files: { path: string; text: string }[] };
  return Object.fromEntries(files.map(({ path, text }) => [`skills/${name}/${path}`, text]));
};

async function install(page: Page) {
  await control(page, OLD);
  const data = { address: ADDRESS, ref: "main", folder: "", commit: OLD, paths: ["skills/review", "skills/notes"] };
  const { results } = await (await page.request.post(`${API}/github/add`, { headers: SAME_ORIGIN, data })).json();
  expect(results.map(({ added }: { added: boolean }) => added)).toEqual([true, true]);
}

async function openSkills(page: Page) {
  await page.goto("/agents");
  await page.getByRole("tab", { name: "Skills" }).click();
  await expect(button(page, "review")).toBeVisible();
}

const status = (page: Page) => page.getByRole("tabpanel").getByRole("status");

for (const width of [1280, 375]) {
  test(`an admin sees what changed on GitHub, takes it, and brings the old version back at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await signIn(page);
    await install(page);
    await openSkills(page);

    await button(page, "Check for Updates").click();
    await expect(status(page)).toHaveText("All up to date.");

    await control(page, NEW);
    await button(page, "Check for Updates").click();
    await expect(status(page)).toHaveText("1 update");
    await expect(page.getByRole("button", { name: /^Update Available/ })).toHaveCount(1);
    await expectNoHorizontalPageScroll(page);
    await button(page, "Update Available for review").click();

    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("1111111 to 2222222 on main")).toBeFocused();
    await expect(dialog.getByRole("group", { name: "Changes in SKILL.md" })).toContainText(`Read it once. ${HOSTILE}`);
    await expect(dialog.getByRole("group", { name: "Changes in new.md" })).toContainText("New notes.");
    await expect(dialog.getByRole("group", { name: "Changes in old.md" })).toContainText("Old notes.");
    await expect(dialog.getByRole("listitem").filter({ hasText: "logo.png" })).toHaveText("logo.png Left out: type not supported");
    await expect(dialog.getByRole("listitem").filter({ hasText: "collect.sh" })).toContainText("Script");
    await expect(dialog.getByRole("group", { name: "Changes in collect.sh" })).toContainText("echo");
    await expect(page.locator('img[src="x"]')).toHaveCount(0);
    expect(await cutOffAtTheRight(page)).toEqual([]);
    expect(await textOf(page, "review")).toEqual({ "skills/review/SKILL.md": BEFORE["skills/review/SKILL.md"], "skills/review/old.md": "Old notes." });

    // The branch moves on while the person reads
    await control(page, NEWER);
    await button(dialog, "Update").click();
    await expect(dialog).toBeHidden();
    await expect(status(page)).toHaveText("All up to date.");
    expect(await textOf(page, "review")).toEqual({ "skills/review/SKILL.md": AFTER["skills/review/SKILL.md"], "skills/review/new.md": "New notes.", "skills/review/collect.sh": "echo" });
    expect((await library(page)).map(({ name, source }) => [name, source.commit])).toEqual([["notes", OLD], ["review", NEW]]);

    await button(page, "review").click();
    await button(dialog, "Restore Previous Version").click();
    await expect(dialog.getByRole("group", { name: "Changes in old.md" })).toContainText("Old notes.");
    await button(dialog, "Cancel").click();
    await expect(button(dialog, "Restore Previous Version")).toBeFocused();
    await button(dialog, "Restore Previous Version").click();
    await button(dialog, "Restore").click();
    await expect(dialog).toBeHidden();
    await expect(status(page)).toHaveText("1 not checked");
    await expect(page.getByText("Not checked.", { exact: true })).toHaveCount(1);
    expect((await library(page)).map(({ name, source }) => [name, source.commit])).toEqual([["notes", OLD], ["review", OLD]]);
    await page.goto("/settings/audit");
    await expect(page.getByRole("row").filter({ hasText: "Previous version restored" })).toHaveCount(1);
  });
}

test("a skill edited here follows GitHub no more", async ({ page }) => {
  await signIn(page);
  await install(page);
  await control(page, NEW);
  await openSkills(page);
  await button(page, "review").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Saving a change ends its updates from GitHub.")).toBeVisible();
  await dialog.getByLabel("Description").fill("Our own.");
  await button(dialog, "Save").click();
  await expect(dialog).toBeHidden();
  await button(page, "Check for Updates").click();
  await expect(status(page)).toHaveText("All up to date.");
  await expect(page.getByRole("button", { name: /^Update Available/ })).toHaveCount(0);
});

test("what cannot be checked says so on the skill, and its text stays", async ({ page }) => {
  await signIn(page);
  await install(page);
  await openSkills(page);
  const text = await textOf(page, "review");
  const says = async (words: string) => {
    await button(page, "Check for Updates").click();
    await expect(page.getByText(words)).toHaveCount(2);
    await expect(status(page)).toHaveText("2 not checked");
  };
  await control(page, NEWER);
  await says("Its folder was moved or deleted.");
  await control(page, OLD, { branches: { trunk: OLD } });
  await says("main is no longer there.");
  await control(page, OLD, { private: true });
  await says("Repository deleted or private.");
  await control(page, OLD, { limited: true });
  await says("Not checked, try in 20 min.");
  expect(await textOf(page, "review")).toEqual(text);
  const bearers = await (await page.request.get(`${GITHUB_STUB_URL}/bearers`)).json();
  expect(bearers).toEqual([null]);
});

test("a newer version that runs a command as it loads is named with its line, and not offered", async ({ page }) => {
  await signIn(page);
  await install(page);
  await openSkills(page);
  const text = await textOf(page, "review");
  const hostile = { ...BEFORE, "skills/review/SKILL.md": md("review", "Today: !`date`") };
  await control(page, NEW, { commits: { [OLD]: BEFORE, [NEW]: hostile } });
  await button(page, "Check for Updates").click();
  await expect(page.getByText("Cannot be updated. SKILL.md runs a command as it loads, on line 6.")).toBeVisible();
  await expect(status(page)).toHaveText("1 cannot be updated");
  await expect(button(page, "Update Available for review")).toHaveCount(0);
  expect(await textOf(page, "review")).toEqual(text);

  const pasted = { name: "pasted", description: "d", files: [{ path: "SKILL.md", text: "---\nname: pasted\nhooks: {}\n---\n" }] };
  const made = await page.request.post(API, { headers: SAME_ORIGIN, data: pasted });
  expect([made.status(), (await made.json()).error]).toEqual([400, "SKILL.md sets up hooks on line 3"]);
});

test("only an admin in the app checks, reads, takes and restores", async ({ page }) => {
  await signIn(page);
  await install(page);
  const [{ _id, revision }] = await library(page);
  const before = (await asked(page)).length;
  const given = async (headers: Record<string, string>) => "previous" in (await (await page.request.get(`${API}/${_id}`, { headers })).json());
  expect([await given(SAME_ORIGIN), await given(ADMIN_AUTH)]).toEqual([true, false]);
  const allRefused = async (headers: Record<string, string>) => {
    for (const answer of [
      await page.request.post(`${API}/updates`, { headers, data: {} }),
      await page.request.get(`${API}/${_id}/update`, { headers }),
      await page.request.post(`${API}/${_id}/update`, { headers, data: { revision, commit: NEW, files: [] } }),
      await page.request.post(`${API}/${_id}/restore`, { headers, data: { revision } }),
    ]) {
      expect(answer.status(), answer.url()).toBe(403);
    }
  };
  await allRefused(ADMIN_AUTH);
  await page.context().clearCookies();
  await signIn(page, "member");
  await allRefused(SAME_ORIGIN);
  expect(await asked(page)).toHaveLength(before);
  await openSkills(page);
  await expect(button(page, "Check for Updates")).toHaveCount(0);
});
