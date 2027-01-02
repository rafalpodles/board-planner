import { test, expect, type Locator, type Page } from "@playwright/test";
import { GITHUB_STUB_URL } from "../playwright.config";
import { ADMIN_AUTH, SAME_ORIGIN } from "./api";
import { cutOffAtTheRight, expectNoHorizontalPageScroll } from "./reachable";
import { seed } from "./seed";
import { signIn } from "./session";

/**
 * BP-1298. An admin pastes the address of a public repository, reads what it has and adds the chosen
 * skills in one step, each at the commit that was shown. GitHub is `e2e/github-stub.mjs`.
 */

const API = "/api/skills";
const REPOSITORY = "acme/skills";
const ADDRESS = `https://github.com/${REPOSITORY}`;
const SHOWN = "1".repeat(40);
const LATER = "2".repeat(40);
const HOSTILE = '<img src=x onerror="document.title=1">';
const md = (name: string, body = `Do ${name}.`) => `---\nname: ${name}\ndescription: >\n  Does ${name} ${HOSTILE}\n---\n\n${body}\n`;

const FILES: Record<string, string> = {
  "README.md": "Skills.",
  "skills/review/SKILL.md": md("review"),
  "skills/review/references/format.md": "One line each.\n",
  "skills/review/scripts/run.py": "print(1)",
  "skills/review/CLAUDE.md": "Loaded by itself.",
  "skills/review/logo.png": "x",
  "skills/review/link.md": "../notes/SKILL.md",
  "skills/notes/SKILL.md": md("release-notes"),
  "skills/big/SKILL.md": md("big", "x".repeat(256 * 1024)),
  "skills/taken/SKILL.md": md("taken"),
  "one/twin/SKILL.md": md("twin"),
  "two/twin/SKILL.md": md("twin"),
};
const SOURCE = { branches: { main: SHOWN }, commits: { [SHOWN]: FILES }, links: ["skills/review/link.md"] };

test.beforeEach(seed);
test.afterEach(({ request }) => request.post(`${GITHUB_STUB_URL}/reset`));

const control = (page: Page, source: Record<string, unknown> = SOURCE) =>
  page.request.post(`${GITHUB_STUB_URL}/control`, { data: { repository: REPOSITORY, source } });
const button = (within: Page | Locator, name: string) => within.getByRole("button", { name, exact: true });
const library = async (page: Page) =>
  (await (await page.request.get(API)).json()) as { _id: string; name: string; source: Record<string, string>; files: { path: string }[] }[];

async function look(page: Page, address = ADDRESS) {
  await page.goto("/agents");
  await page.getByRole("tab", { name: "Skills" }).click();
  await button(page, "Add from GitHub").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Address").fill(address);
  await button(dialog, "Find Skills").click();
  return dialog;
}

for (const width of [1280, 375]) {
  test(`an admin reads what a repository has and adds two of its skills at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await signIn(page);
    await control(page);
    const taken = { name: "taken", description: "d", files: [{ path: "SKILL.md", text: "mine" }] };
    expect((await page.request.post(API, { headers: SAME_ORIGIN, data: taken })).status()).toBe(201);

    const dialog = await look(page);
    await expect(dialog.getByText("6 skills on main")).toBeFocused();
    const box = (name: string) => dialog.getByRole("checkbox", { name, exact: true });
    for (const name of ["review", "release-notes"]) await expect(box(name)).toBeChecked();
    for (const name of ["big", "taken"]) await expect(box(name)).toBeDisabled();
    await expect(dialog.getByText("one/twin", { exact: true })).toBeVisible();
    await expect(dialog.getByText("Same name as one/twin")).toBeVisible();
    await box("twin").first().uncheck();
    await expect(box("twin").nth(1)).toBeEnabled();
    await expect(dialog.getByText("SKILL.md is too large: at most 256 KB")).toBeVisible();
    await expect(dialog.getByText("Already in the library")).toBeVisible();
    await expect(dialog.getByText(`Does review ${HOSTILE}`)).toBeVisible();
    expect(await library(page)).toHaveLength(1);

    await dialog.getByRole("button", { name: /^Files of review:/ }).click();
    await expect(dialog.getByRole("listitem").filter({ has: button(dialog, "scripts/run.py") }).last()).toContainText("8 B Script");
    await expect(dialog.getByText("CLAUDE.md")).toContainText("Left out: name not allowed");
    await expect(dialog.getByText("logo.png")).toContainText("Left out: type not supported");
    await button(dialog, "scripts/run.py").click();
    await expect(dialog.locator("pre")).toHaveText("print(1)");
    await expect(dialog.getByText("link.md")).toContainText("Left out: link");
    await button(dialog, "SKILL.md").click();
    await expect(dialog.locator("pre")).toHaveText(FILES["skills/review/SKILL.md"]);
    await expect(page.locator('img[src="x"]')).toHaveCount(0);
    await expectNoHorizontalPageScroll(page);
    expect(await cutOffAtTheRight(page)).toEqual([]);

    // The branch moves while the person reads
    const moved = { ...FILES, "skills/review/SKILL.md": md("review", "Something else.") };
    await control(page, { ...SOURCE, branches: { main: LATER }, commits: { [SHOWN]: FILES, [LATER]: moved } });
    await button(dialog, "Add 2 Skills").click();
    await expect(dialog).toBeHidden();

    const kept = await library(page);
    expect(kept.map(({ name, source }) => [name, source.path, source.commit, source.ref])).toEqual([
      ["release-notes", "skills/notes", SHOWN, "main"],
      ["review", "skills/review", SHOWN, "main"],
      ["taken", undefined, "", undefined],
    ]);
    const review = await (await page.request.get(`${API}/${kept[1]._id}`)).json();
    expect(review.source).toMatchObject({ kind: "github", address: ADDRESS });
    expect(review.files.map(({ path, text }: { path: string; text: string }) => [path, text])).toEqual([
      ["SKILL.md", FILES["skills/review/SKILL.md"]],
      ["references/format.md", FILES["skills/review/references/format.md"]],
      ["scripts/run.py", "print(1)"],
    ]);

    await button(page, "review").click();
    await expect(dialog.getByRole("link", { name: "From GitHub, 1111111" })).toHaveAttribute("href", `${ADDRESS}/tree/${SHOWN}/skills/review`);
    await page.goto("/settings/audit");
    await expect(page.getByRole("row").filter({ hasText: `Taken from ${ADDRESS}, skills/review, at ${SHOWN}` })).toHaveCount(1);
  });
}

test("a folder's address shows and adds that one", async ({ page }) => {
  await signIn(page);
  await control(page, { ...SOURCE, branches: { main: LATER, "team/v2": SHOWN }, commits: { [SHOWN]: FILES, [LATER]: {} } });
  const dialog = await look(page, `${ADDRESS}/tree/team/v2/skills/notes`);
  await expect(dialog.getByText("1 skill on team/v2")).toBeVisible();
  await button(dialog, "Add 1 Skill").click();
  await expect(dialog).toBeHidden();
  expect((await library(page)).map(({ name, source }) => [name, source.ref, source.path])).toEqual([["release-notes", "team/v2", "skills/notes"]]);
});

test("what cannot be read is refused in one sentence, and nothing is shown", async ({ page }) => {
  await signIn(page);
  await control(page);
  const dialog = await look(page, "https://evil.example/acme/skills");
  const refused = async (address: string, words: string) => {
    await dialog.getByLabel("Address").fill(address);
    await button(dialog, "Find Skills").click();
    await expect(dialog.getByRole("alert")).toHaveText(words);
    await expect(dialog.getByRole("list")).toHaveCount(0);
  };
  const notAnAddress = "Paste an address like https://github.com/owner/repository.";
  await expect(dialog.getByRole("alert")).toHaveText(notAnAddress);
  await refused(`${ADDRESS}/tree/main/../../other`, notAnAddress);
  await refused(`${ADDRESS}/tree/main/skills/%2e%2e/x`, notAnAddress);
  expect(await (await page.request.get(`${GITHUB_STUB_URL}/asked`)).json()).toEqual([]);

  await refused(`${ADDRESS}/tree/main/nope`, "There is no such folder there.");
  await control(page, { ...SOURCE, commits: { [SHOWN]: { "README.md": "Nothing." } } });
  await refused(ADDRESS, "No SKILL.md found there.");
  await control(page, { ...SOURCE, private: true });
  await refused(ADDRESS, "There is no public repository there. Add a private skill with New Skill.");
  await control(page, { ...SOURCE, limited: true });
  await refused(ADDRESS, "GitHub takes no more requests now. Try again in 20 minutes.");
  const bearers = await (await page.request.get(`${GITHUB_STUB_URL}/bearers`)).json();
  expect(bearers).toEqual([null]);
});

test("only an admin in the app looks, reads and adds", async ({ page }) => {
  await control(page);
  const place = { address: ADDRESS, ref: "main", folder: "", commit: SHOWN };
  const allRefused = async (headers: Record<string, string>) => {
    const query = new URLSearchParams({ address: ADDRESS, commit: SHOWN, path: "README.md", sha: SHOWN });
    for (const answer of [
      await page.request.post(`${API}/github`, { headers, data: { address: ADDRESS } }),
      await page.request.get(`${API}/github/file?${query}`, { headers }),
      await page.request.post(`${API}/github/add`, { headers, data: { ...place, paths: ["skills/notes"] } }),
    ]) {
      expect(answer.status(), answer.url()).toBe(403);
    }
  };
  await allRefused(ADMIN_AUTH);
  await signIn(page, "member");
  await allRefused(SAME_ORIGIN);
  expect(await (await page.request.get(`${GITHUB_STUB_URL}/asked`)).json()).toEqual([]);
  await page.goto("/agents");
  await page.getByRole("tab", { name: "Skills" }).click();
  await expect(page.getByText("An admin authors skills")).toBeVisible();
  await expect(button(page, "Add from GitHub")).toHaveCount(0);
});
