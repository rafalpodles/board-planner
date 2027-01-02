import { test, expect, type Locator, type Page } from "@playwright/test";
import { ADMIN_AUTH, MEMBER_AUTH, SAME_ORIGIN } from "./api";
import { cutOffAtTheRight, expectNoHorizontalPageScroll, expectNothingClippedIn } from "./reachable";
import { seed } from "./seed";
import { signIn } from "./session";

/**
 * BP-1262. The organisation's library of skills, on the Agents page beside the gates and steps: an
 * admin pastes, edits and deletes one, each lands in the audit log, each limit says its number,
 * everybody else reads them, and no machine credential changes one.
 */

const API = "/api/skills";
const HOSTILE = '<img src=x onerror="document.title=1">';
const PASTED = `---\nname: release-notes\ndescription: Writes the release notes ${HOSTILE}\n---\n\n# Release notes\n\n${HOSTILE}\n`;

const skill = (over: Record<string, unknown> = {}) => ({
  name: "review",
  description: "Reviews a change",
  files: [{ path: "SKILL.md", text: "Look at it." }],
  ...over,
});

test.beforeEach(seed);

async function openSkills(page: Page) {
  await page.goto("/agents");
  await page.getByRole("tab", { name: "Skills" }).click();
  await expect(page.getByRole("tabpanel", { name: "Skills" }).getByRole("list").or(page.getByText("No skills yet."))).toBeVisible();
}

const button = (within: Page | Locator, name: string) => within.getByRole("button", { name, exact: true });

async function expectRoom(page: Page) {
  await expectNoHorizontalPageScroll(page);
  expect(await cutOffAtTheRight(page)).toEqual([]);
  await expectNothingClippedIn(page.getByRole("tabpanel", { name: "Skills" }).getByRole("list"));
}

async function expectRoomIn(dialog: Locator) {
  const past = await dialog.evaluate((el) => {
    const edge = el.getBoundingClientRect().right;
    const scrolled = [el, ...el.children].map((box) => box.scrollWidth - box.clientWidth);
    const controls = [...el.querySelectorAll("button, input, textarea, p, h2")].map((box) => box.getBoundingClientRect().right - edge);
    return Math.max(...scrolled, ...controls);
  });
  expect(past).toBeLessThanOrEqual(0);
}

for (const width of [1280, 375]) {
  test(`an admin pastes, edits and deletes a skill at ${width} px, and the audit log has each`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await signIn(page);
    await openSkills(page);
    await expect(page.getByText("No skills yet.")).toBeVisible();
    await expect(page.getByText("Instructions for agents.", { exact: true })).toBeVisible();

    await button(page, "New Skill").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Instructions (SKILL.md)").fill(PASTED);
    await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue("release-notes");
    await button(dialog, "+ Add File").click();
    await dialog.getByLabel("File Name").fill("references/format.md");
    await dialog.getByLabel("Text", { exact: true }).fill("One line each.");
    await expectRoomIn(dialog);
    await button(dialog, "Create").click();
    await expect(dialog).toBeHidden();

    await expect(page.getByText(/^2 files · /)).toBeVisible();
    await expect(page.getByTestId("skills-usage")).toContainText("1 of 30 skills");
    await expect(page.getByText(`Writes the release notes ${HOSTILE}`)).toBeVisible();
    await expect(page.locator('img[src="x"]')).toHaveCount(0);
    await expectRoom(page);

    await button(page, "release-notes").click();
    await expect(dialog.getByLabel("Instructions (SKILL.md)")).toHaveValue(PASTED);
    await expect(dialog.getByLabel("File Name")).toHaveValue("references/format.md");
    await expect(dialog.getByText(/^Edited by admin on /)).toBeVisible();
    await button(dialog, "Remove references/format.md").click();
    await dialog.getByLabel("Instructions (SKILL.md)").fill("Shorter.");
    await button(dialog, "Save").click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText("1 file · 8 B")).toBeVisible();
    await expect(button(page, "release-notes")).toBeFocused();

    await button(page, "Delete release-notes").click();
    await button(dialog, "Delete").click();
    await expect(page.getByText("No skills yet.")).toBeVisible();
    await expect(button(page, "New Skill")).toBeFocused();

    await page.goto("/settings/audit");
    const rows = page.getByRole("row").filter({ hasText: "release-notes" });
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText(/admin.*Skill deleted/);
    await expect(rows.nth(1)).toContainText(/Skill changed.*SKILL\.md changed; references\/format\.md removed/);
    await expect(rows.nth(2)).toContainText(/Skill created.*2 files/);
  });
}

test("a name of 64 letters with no hyphen fits the list and both dialogs on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await signIn(page);
  const name = "m".repeat(64);
  expect((await page.request.post(API, { headers: SAME_ORIGIN, data: skill({ name }) })).status()).toBe(201);
  await openSkills(page);
  await expectRoom(page);

  const dialog = page.getByRole("dialog");
  await button(page, `Delete ${name}`).click();
  await expect(dialog.getByRole("heading", { name: `Delete ${name}?` })).toBeVisible();
  await expectRoomIn(dialog);
  await button(dialog, "Cancel").click();
  await button(page, name).click();
  await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue(name);
  await expectRoomIn(dialog);
});

test("every limit is refused with its number, and the dialog keeps what was pasted", async ({ page }) => {
  await signIn(page);
  await openSkills(page);
  const dialog = page.getByRole("dialog");
  await button(page, "New Skill").click();
  await dialog.getByLabel("Name", { exact: true }).fill("too-big");
  await dialog.getByLabel("Description").fill("d");
  await dialog.getByLabel("Instructions (SKILL.md)").fill("x".repeat(256 * 1024 + 1));
  await button(dialog, "Create").click();
  await expect(dialog.getByRole("alert")).toContainText("at most 256 KB");
  await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue("too-big");

  const post = (data: unknown) => page.request.post(API, { headers: SAME_ORIGIN, data });
  const refusal = async (data: unknown) => {
    const response = await post(data);
    expect(response.status()).toBe(400);
    return ((await response.json()) as { error: string }).error;
  };
  const files = (count: number, bytes: number) =>
    Array.from({ length: count }, (_, i) => ({ path: i === 0 ? "SKILL.md" : `f${i}.md`, text: "x".repeat(bytes) }));

  expect(await refusal(skill({ files: files(1, 256 * 1024 + 1) }))).toContain("at most 256 KB");
  expect(await refusal(skill({ files: files(81, 1) }))).toContain("at most 80 files");
  expect(await refusal(skill({ files: files(9, 250 * 1024) }))).toContain("at most 2 MB");

  for (let i = 0; i < 5; i++) expect((await post(skill({ name: `big-${i}`, files: files(8, 256 * 1024) }))).status()).toBe(201);
  expect(await refusal(skill())).toContain("at most 10 MB");

  const skills = (await (await page.request.get(API)).json()) as { _id: string; revision: number }[];
  for (const { _id, revision } of skills) {
    expect((await page.request.delete(`${API}/${_id}`, { headers: SAME_ORIGIN, data: { revision } })).status()).toBe(200);
  }
  for (let i = 0; i < 30; i++) expect((await post(skill({ name: `s-${i}` }))).status()).toBe(201);
  expect(await refusal(skill())).toContain("at most 30 skills");

  // The same refusal where a person meets it
  await dialog.getByLabel("Instructions (SKILL.md)").fill("Small.");
  await button(dialog, "Create").click();
  await expect(dialog.getByRole("alert")).toContainText("at most 30 skills");
});

test("skills saved at the same moment do not take the library past 10 MB", async ({ page }) => {
  await signIn(page);
  const files = Array.from({ length: 8 }, (_, i) => ({ path: i === 0 ? "SKILL.md" : `f${i}.md`, text: "x".repeat(256 * 1024) }));
  const answers = await Promise.all(
    Array.from({ length: 8 }, (_, i) => page.request.post(API, { headers: SAME_ORIGIN, data: skill({ name: `s-${i}`, files }) }))
  );
  for (const answer of answers) expect([201, 400]).toContain(answer.status());
  const skills = (await (await page.request.get(API)).json()) as { bytes: number }[];
  expect(skills.reduce((sum, { bytes }) => sum + bytes, 0)).toBeLessThanOrEqual(10 * 1024 * 1024);
  expect(skills).toHaveLength(answers.filter((answer) => answer.status() === 201).length);
});

test("an edit made on an older version is refused beside the text, which stays", async ({ page }) => {
  await signIn(page);
  const made = (await (await page.request.post(API, { headers: SAME_ORIGIN, data: skill() })).json()) as { _id: string; revision: number };
  await openSkills(page);
  await button(page, "review").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Instructions (SKILL.md)").fill("mine");

  const theirs = { ...skill({ files: [{ path: "SKILL.md", text: "theirs" }] }), revision: made.revision };
  expect((await page.request.put(`${API}/${made._id}`, { headers: SAME_ORIGIN, data: theirs })).status()).toBe(200);
  await button(dialog, "Save").click();
  await expect(dialog.getByRole("alert")).toContainText("Somebody else changed this skill");
  await expect(dialog.getByLabel("Instructions (SKILL.md)")).toHaveValue("mine");

  const stale = await page.request.delete(`${API}/${made._id}`, { headers: SAME_ORIGIN, data: { revision: made.revision } });
  expect(stale.status()).toBe(409);
  const kept = await (await page.request.get(`${API}/${made._id}`)).json();
  expect(kept.files).toEqual([{ path: "SKILL.md", text: "theirs", bytes: 6 }]);
  expect(kept.previous).toMatchObject({ name: "review", files: [{ path: "SKILL.md", text: "Look at it." }] });
});

test("everybody reads the skills, and only an admin in the app changes one", async ({ page }) => {
  await signIn(page);
  const made = (await (await page.request.post(API, { headers: SAME_ORIGIN, data: skill() })).json()) as { _id: string };
  const one = `${API}/${made._id}`;

  const readsAndCannotChange = async (headers: Record<string, string>) => {
    for (const answer of [await page.request.get(API, { headers }), await page.request.get(one, { headers })]) {
      expect(answer.status(), answer.url()).toBe(200);
    }
    expect(await (await page.request.get(one, { headers })).json()).not.toHaveProperty("previous");
    for (const answer of [
      await page.request.post(API, { headers, data: skill({ name: "other" }) }),
      await page.request.put(one, { headers, data: { ...skill({ description: "changed" }), revision: 1 } }),
      await page.request.delete(one, { headers, data: { revision: 1 } }),
    ]) {
      expect(answer.status(), `${answer.url()} ${await answer.text()}`).toBe(403);
    }
  };

  await page.context().clearCookies();
  await readsAndCannotChange(ADMIN_AUTH);
  await readsAndCannotChange(MEMBER_AUTH);

  for (const who of ["owner", "member"] as const) {
    await page.context().clearCookies();
    await signIn(page, who);
    await readsAndCannotChange(SAME_ORIGIN);
  }

  await openSkills(page);
  await expect(page.getByText("An admin authors skills")).toBeVisible();
  for (const name of ["New Skill", "Delete review"]) await expect(button(page, name)).toHaveCount(0);
  await button(page, "review").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Instructions (SKILL.md)")).toHaveValue("Look at it.");
  await expect(dialog.getByLabel("Instructions (SKILL.md)")).not.toBeEditable();
  await expect(button(dialog, "Save")).toHaveCount(0);
  await button(dialog, "Done").click();

  const skills = (await (await page.request.get(API)).json()) as { name: string; description: string }[];
  expect(skills.map(({ name, description }) => [name, description])).toEqual([["review", "Reviews a change"]]);
});
