import { test, expect, type Page } from "@playwright/test";
import { ORGANISATIONS_PLATFORM_ORIGIN, RUN_ORGANISATIONS_SERVER } from "../playwright.config";
import { ACME, ORGANISATIONS_API, asOrganisation, originOf, seedTwoOrganisations } from "./organisations";
import { apiCode, freshAddress, provideAddressAndCode, withDb } from "./platform-sign-in";

test.skip(!RUN_ORGANISATIONS_SERVER, "needs the ORGANISATION_DOMAIN server — set E2E_ORGANISATIONS_SERVER=1");

const PASSWORD = "initech-password-1";

async function fillTheForm(page: Page, name: string, fields: { slug?: string; username?: string } = {}) {
  await page.getByRole("button", { name: "Create an Organisation" }).click();
  await page.getByLabel("Organisation Name").fill(name);
  if (fields.slug !== undefined) await page.getByLabel("Organisation Address").fill(fields.slug);
  await page.getByLabel("Your Name").fill("Bill Lumbergh");
  if (fields.username !== undefined) await page.getByLabel("Username").fill(fields.username);
  await page.getByLabel("Password").fill(PASSWORD);
}

const organisationWithSlug = (slug: string) => withDb((db) => db.collection("organisations").findOne({ slug }));

test.beforeEach(async () => {
  await seedTwoOrganisations();
});

test.describe("BP-673: creating an organisation from the platform host", () => {
  test("a new address proves itself, names an organisation, and lands in it as its administrator, with the agent catalog seeded", async ({ page }) => {
    const email = freshAddress("bill");
    await provideAddressAndCode(page, email);
    await expect(page.getByTestId("no-organisations")).toBeVisible();

    await fillTheForm(page, "Initech Systems");
    await expect(page.getByLabel("Organisation Address")).toHaveValue("initech-systems");
    await expect(page.getByLabel("Username")).toHaveValue(/^bill-/);
    await page.screenshot({ path: "e2e/.artifacts/bp673-form.png" });
    await page.getByRole("button", { name: "Create the Organisation" }).click();

    await page.waitForURL(`${originOf("initech-systems")}/projects`);
    await expect(page.getByRole("button", { name: /Account menu/ })).toBeVisible();
    await page.screenshot({ path: "e2e/.artifacts/bp673-landed.png" });

    const organisation = await organisationWithSlug("initech-systems");
    expect(organisation?.name).toBe("Initech Systems");
    const admin = await withDb((db) => db.collection("users").findOne({ organisation: organisation!._id, email }));
    expect(admin).toMatchObject({ role: "admin", kind: "human", emailVouchedByAdmin: false });
    expect(admin?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(await withDb((db) => db.collection("agents").countDocuments({ organisation: organisation!._id }))).toBeGreaterThan(0);

    const me = await page.request.get(`${originOf("initech-systems")}/api/projects`);
    expect(me.status()).toBe(200);
    expect(JSON.stringify(await me.json())).not.toContain(ACME.projectName);
  });

  for (const ticked of [true, false]) {
    test(`BP-1009: a new organisation is remembered for the next visit only when the box was ${ticked ? "ticked" : "left unticked"}`, async ({ page }) => {
      const slug = `remember-${ticked ? "yes" : "no"}-${Date.now()}`;
      await provideAddressAndCode(page, freshAddress("remember"));
      await fillTheForm(page, `Remember ${ticked ? "yes" : "no"}`, { slug });
      const box = page.getByRole("checkbox", { name: /Next time you go straight to this organisation/ });
      await expect(box).not.toBeChecked();
      if (ticked) await box.check();
      await page.getByRole("button", { name: "Create the Organisation" }).click();
      await page.waitForURL(`${originOf(slug)}/projects`);

      const remembered = (await page.context().cookies(ORGANISATIONS_PLATFORM_ORIGIN)).filter((cookie) => cookie.name.endsWith("bp_last_organisation"));
      const created = await organisationWithSlug(slug);
      expect(remembered.map((cookie) => cookie.value)).toEqual(ticked ? [String(created!._id)] : []);

      await page.goto(`${ORGANISATIONS_PLATFORM_ORIGIN}/`);
      if (ticked) await page.waitForURL(`${originOf(slug)}/projects`);
      else await expect(page.getByLabel("E-mail Address")).toBeVisible();
    });
  }

  test("an address already taken, or reserved, is unavailable in the same words, and a malformed one says the rule", async ({ page }) => {
    const email = freshAddress("taken");
    await provideAddressAndCode(page, email);

    for (const slug of [ACME.slug, "login", "mcp"]) {
      await fillTheForm(page, "Copycat", { slug });
      await page.getByRole("button", { name: "Create the Organisation" }).click();
      await expect(page.getByTestId("sign-in-error")).toHaveText("That address is not available. Try another.");
      await page.getByRole("button", { name: "Back" }).click();
    }

    await fillTheForm(page, "Copycat", { slug: "-x" });
    await page.getByRole("button", { name: "Create the Organisation" }).click();
    await expect(page.getByTestId("sign-in-error")).toHaveText(/3 to 40 lowercase letters/);
    expect(await withDb((db) => db.collection("organisations").countDocuments({ name: "Copycat" }))).toBe(0);
  });

  test("BP-1010: a name another organisation has, in any case, or one that reads as a reserved address, is unavailable and creates nothing", async ({ page }) => {
    await provideAddressAndCode(page, freshAddress("namesake"));

    for (const name of ["Acme", "ACME", "Àcme", "login"]) {
      await fillTheForm(page, name, { slug: "namesake-ltd" });
      await page.getByRole("button", { name: "Create the Organisation" }).click();
      await expect(page.getByTestId("sign-in-error")).toHaveText("That name is not available. Try another.");
      await page.getByRole("button", { name: "Back" }).click();
    }
    expect(await organisationWithSlug("namesake-ltd")).toBeNull();
  });

  test("someone with an organisation already can create another, and both stay theirs", async ({ page }) => {
    const email = freshAddress("both");
    await withDb((db) => db.collection("users").updateOne({ _id: ACME.adminId }, { $set: { email, emailVerifiedAt: new Date() } }));

    await provideAddressAndCode(page, email);
    await expect(page.getByText("Signing in to Acme")).toBeVisible();
    await page.getByRole("button", { name: "Create Another Organisation" }).click();
    await page.getByLabel("Organisation Name").fill("Second Shop");
    await page.getByLabel("Your Name").fill("Boss");
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("button", { name: "Create the Organisation" }).click();
    await page.waitForURL(`${originOf("second-shop")}/projects`);

    const [acme, second] = await withDb(async (db) => [
      await db.collection("users").findOne({ _id: ACME.adminId }),
      await db.collection("users").findOne({ email, organisation: (await db.collection("organisations").findOne({ slug: "second-shop" }))!._id }),
    ]);
    expect(acme).toMatchObject({ email, role: "admin" });
    expect(second).toMatchObject({ role: "admin", fullName: "Boss" });
    expect(String(second!._id)).not.toBe(String(ACME.adminId));
  });

  test("BP-1079: ?start is the sign-up: it says so before the code, opens the form after it, and ignores a remembered organisation", async ({ page }) => {
    const slug = `start-${Date.now()}`;
    await page.goto(`${ORGANISATIONS_PLATFORM_ORIGIN}/`);
    await expect(page.getByRole("heading", { name: "Sign in to Board Planner" })).toBeVisible();
    await page.getByRole("link", { name: "Create an Organisation" }).click();
    await page.waitForURL(`${ORGANISATIONS_PLATFORM_ORIGIN}/?start`);
    await expect(page.getByRole("heading", { name: "Create Your Organisation" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Sign In", exact: true })).toHaveAttribute("href", "/");

    await provideAddressAndCode(page, freshAddress("starter"), ORGANISATIONS_PLATFORM_ORIGIN, "/?start");
    await expect(page.getByTestId("create-organisation")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Create Your Organisation" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Use Another E-mail Address" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Instead$/ })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Back" })).toHaveCount(0);
    await page.getByLabel("Organisation Name").fill("Starter Co");
    await page.getByLabel("Organisation Address").fill(slug);
    await page.getByLabel("Your Name").fill("Peter Gibbons");
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByRole("checkbox", { name: /Next time you go straight to this organisation/ }).check();
    await page.getByRole("button", { name: "Create the Organisation" }).click();
    await page.waitForURL(`${originOf(slug)}/projects`);

    await page.goto(`${ORGANISATIONS_PLATFORM_ORIGIN}/?start`);
    await expect(page.getByRole("heading", { name: "Create Your Organisation" })).toBeVisible();
    await expect(page.getByLabel("E-mail Address")).toBeVisible();
    await page.goto(`${ORGANISATIONS_PLATFORM_ORIGIN}/`);
    await page.waitForURL(`${originOf(slug)}/projects`);
  });

  test("BP-1079: an address that already has an organisation still lands on the form from ?start, with the way to its organisation", async ({ page }) => {
    const email = freshAddress("member");
    await withDb((db) => db.collection("users").updateOne({ _id: ACME.adminId }, { $set: { email, emailVerifiedAt: new Date() } }));

    await provideAddressAndCode(page, email, ORGANISATIONS_PLATFORM_ORIGIN, "/?start");
    await expect(page.getByTestId("create-organisation")).toBeVisible();
    await page.getByRole("button", { name: "Sign in to Acme instead" }).click();
    await expect(page.getByText("Signing in to Acme")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Sign in to Board Planner" })).toBeVisible();
  });

  test("a Polish name becomes a plain address", async ({ page }) => {
    await provideAddressAndCode(page, freshAddress("krakow"));
    await page.getByRole("button", { name: "Create an Organisation" }).click();
    await page.getByLabel("Organisation Name").fill("Zażółć Gęślą Kraków");
    await expect(page.getByLabel("Organisation Address")).toHaveValue("zazolc-gesla-krakow");
  });

  test("it exists on the platform host only, needs a proven address, and an address creates three a day", async ({ request }) => {
    expect((await request.post(`${ORGANISATIONS_API}/api/sign-in/organisation`, { headers: asOrganisation(ACME), data: {} })).status()).toBe(404);

    const email = freshAddress("many");
    for (let n = 1; n <= 4; n++) {
      const signedIn = await apiCode(request, email);
      const created = await request.post(`${ORGANISATIONS_API}/api/sign-in/organisation`, {
        headers: signedIn,
        data: { name: `Shop ${n}`, slug: `shop-${n}-${Date.now()}`, fullName: "Owner", username: "owner", password: PASSWORD },
      });
      expect(created.status(), `organisation ${n}`).toBe(n <= 3 ? 201 : 429);
      const again = await request.post(`${ORGANISATIONS_API}/api/sign-in/organisation`, {
        headers: signedIn,
        data: { name: "Again", slug: `again-${n}-${Date.now()}`, fullName: "Owner", username: "owner", password: PASSWORD },
      });
      if (n <= 3) expect(again.status(), "a sign-in is spent by the organisation it created").toBe(401);
    }
  });

  test("BP-1010: ten taken names in an hour end the guessing, so a name cannot be probed for a customer", async ({ request }) => {
    const signedIn = await apiCode(request, freshAddress("probe"));
    const tryName = (name: string, n: number) =>
      request.post(`${ORGANISATIONS_API}/api/sign-in/organisation`, {
        headers: signedIn,
        data: { name, slug: `probe-${n}-${Date.now()}`, fullName: "Owner", username: "owner", password: PASSWORD },
      });

    for (let n = 1; n <= 10; n++) expect((await tryName("Acme", n)).status(), `try ${n}`).toBe(400);
    const stopped = await tryName("Initech Probe", 11);
    expect(stopped.status()).toBe(429);
    expect(await stopped.json()).toEqual({ error: "Too many names tried. Try again in an hour." });
  });

  // BP-674: the limits are on the mailbox and the company, not on how an address happens to be spelt
  const createOne = async (request: Parameters<typeof apiCode>[0], email: string, n: number) => {
    const signedIn = await apiCode(request, email);
    return request.post(`${ORGANISATIONS_API}/api/sign-in/organisation`, {
      headers: signedIn,
      data: { name: `Alias ${n}`, slug: `alias-${n}-${Date.now()}`, fullName: "Owner", username: "owner", password: PASSWORD },
    });
  };

  test("spellings of one Gmail mailbox share the three a day", async ({ request }) => {
    const base = `alias${Date.now()}`;
    const spellings = [`${base}@gmail.com`, `${base}+shop@gmail.com`, `${base[0]}.${base.slice(1)}@googlemail.com`, `${base}+four@gmail.com`];
    for (const [n, email] of spellings.entries()) {
      expect((await createOne(request, email, n)).status(), email).toBe(n < 3 ? 201 : 429);
    }
  });

  // Eight, under the ten a network gets, so it is the company that is refused and not the address it comes from
  test("a company domain gets eight organisations a day however many addresses it mints", async ({ request }) => {
    const company = `corp-${Date.now()}.example`;
    for (let n = 1; n <= 9; n++) {
      expect((await createOne(request, `person${n}@${company}`, n)).status(), `company address ${n}`).toBe(n <= 8 ? 201 : 429);
    }
  });

  // Nine, past the eight a company gets and under the ten a network gets, so only the exemption can let the ninth through
  test("a public mail provider is not held to the company-domain limit", async ({ request }) => {
    for (let n = 1; n <= 9; n++) {
      expect((await createOne(request, `someone${n}-${Date.now()}@gmail.com`, n)).status(), `gmail address ${n}`).toBe(201);
    }
  });

  test("attempts that create nothing do not spend the company's share", async ({ request }) => {
    const company = `corp-${Date.now()}.example`;
    for (let n = 1; n <= 5; n++) {
      expect((await createOne(request, `lead@${company}`, n)).status(), `lead's attempt ${n}`).toBe(n <= 3 ? 201 : 429);
    }
    // Three organisations exist, so three is what the company has spent, however often the lead was turned away
    const spent = await withDb((db) => db.collection("ratelimits").findOne({ _id: `organisation-sign-up:domain:${company}` } as never));
    expect(spent?.count).toBe(3);
  });

  test("a burst of requests on one proven address creates one organisation, not one each", async ({ request }) => {
    const signedIn = await apiCode(request, freshAddress("burst"));
    const answers = await Promise.all(
      Array.from({ length: 6 }, (_, n) =>
        request.post(`${ORGANISATIONS_API}/api/sign-in/organisation`, {
          headers: signedIn,
          data: { name: `Burst ${n}`, slug: `burst-${n}-${Date.now()}`, fullName: "Owner", username: "owner", password: PASSWORD },
        })
      )
    );
    expect(answers.map((answer) => answer.status()).filter((status) => status === 201)).toHaveLength(1);
    expect(await withDb((db) => db.collection("organisations").countDocuments({ name: /^Burst / }))).toBe(1);
  });

  test("on a phone the form fits the screen", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await provideAddressAndCode(page, freshAddress("phone"));
    await fillTheForm(page, "A Very Long Organisation Name For A Small Screen");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    await page.screenshot({ path: "e2e/.artifacts/bp673-phone.png" });
  });
});
