import { test, expect, type APIRequestContext } from "@playwright/test";
import { ADMIN_AUTH, SAME_ORIGIN, signInApi } from "./api";
import { ADMIN_PASSWORD, ADMIN_USERNAME, MEMBER_ID, PROJECT_KEY, seed } from "./seed";

/**
 * BP-1186. A member's grant, a group mapping and a board's repository all outlive the token that wrote them, so a
 * token read off a worker's disk may only take access away, and may move the repository only while no worker runs
 * agent-written code into it. A person signed in still does all of it.
 */

const API = `/api/projects/${PROJECT_KEY}`;

async function personSignedIn(playwright: typeof import("@playwright/test").request, baseURL: string | undefined) {
  const person = await playwright.newContext({ baseURL });
  await signInApi(person, ADMIN_USERNAME, ADMIN_PASSWORD);
  return person;
}

async function relationOfMember(request: APIRequestContext) {
  const listed = await request.get(`${API}/members`, { headers: ADMIN_AUTH });
  expect(listed.status(), await listed.text()).toBe(200);
  return ((await listed.json()) as { _id: string; relation: string | null }[]).find((m) => m._id === String(MEMBER_ID))?.relation ?? null;
}

async function project(request: APIRequestContext) {
  const read = await request.get(API, { headers: ADMIN_AUTH });
  expect(read.status(), await read.text()).toBe(200);
  return read.json();
}

test.beforeEach(seed);

test("a token may lower or remove a member but not add or raise one, and a signed-in person may", async ({ request, playwright, baseURL }) => {
  const setMember = (relation: string, headers: Record<string, string> = ADMIN_AUTH, via = request) =>
    via.put(`${API}/members`, { headers, data: { userId: String(MEMBER_ID), relation } });
  expect(await relationOfMember(request)).toBe("member");

  const raised = await setMember("owner");
  expect(raised.status()).toBe(403);
  expect((await raised.json()).error).toMatch(/may only lower a member's role or remove them/);
  expect(await relationOfMember(request)).toBe("member");

  expect((await setMember("viewer")).status()).toBe(200);
  expect(await relationOfMember(request)).toBe("viewer");

  const removed = await request.delete(`${API}/members?userId=${MEMBER_ID}`, { headers: ADMIN_AUTH });
  expect(removed.status(), await removed.text()).toBe(200);
  expect(await relationOfMember(request)).toBeNull();

  const readded = await setMember("viewer");
  expect(readded.status()).toBe(403);
  expect((await readded.json()).error).toMatch(/may only lower a member's role or remove them/);
  expect(await relationOfMember(request)).toBeNull();

  const person = await personSignedIn(playwright.request, baseURL);
  const added = await setMember("owner", SAME_ORIGIN, person);
  expect(added.status(), await added.text()).toBe(200);
  expect(await relationOfMember(request)).toBe("owner");
  await person.dispose();
});

test("a token may clear a group mapping but not add one, and a signed-in person may add it", async ({ request, playwright, baseURL }) => {
  const mapping = { map: [{ group: "staff", role: "member" }] };

  const added = await request.put(`${API}/group-roles`, { headers: ADMIN_AUTH, data: mapping });
  expect(added.status()).toBe(403);
  expect((await added.json()).error).toMatch(/may only remove a group mapping or lower its role/);

  const read = () => request.get(`${API}/group-roles`, { headers: ADMIN_AUTH }).then((r) => r.json());
  expect((await read()).map).toEqual([]);

  // The e2e server configures an OpenID Connect provider, so a person's mapping is stored
  const person = await personSignedIn(playwright.request, baseURL);
  const byPerson = await person.put(`${API}/group-roles`, { headers: SAME_ORIGIN, data: mapping });
  expect(byPerson.status(), await byPerson.text()).toBe(200);
  await person.dispose();
  expect((await read()).map).toEqual(mapping.map);

  const cleared = await request.put(`${API}/group-roles`, { headers: ADMIN_AUTH, data: { map: [] } });
  expect(cleared.status(), await cleared.text()).toBe(200);
  expect((await read()).map).toEqual([]);
});

test("a token may move the repository only while workers are off, and a signed-in person any time", async ({ request, playwright, baseURL }) => {
  const before = await project(request);
  expect(before.worker.enabled).toBe(true);

  const moved = await request.put(API, { headers: ADMIN_AUTH, data: { repositoryUrl: "https://github.com/elsewhere/by-token" } });
  expect(moved.status()).toBe(403);
  expect((await moved.json()).error).toMatch(/only while workers are off/);
  const listed = await request.put(API, { headers: ADMIN_AUTH, data: { additionalRepositories: [{ url: "https://github.com/elsewhere/by-token" }] } });
  expect(listed.status()).toBe(403);
  expect((await listed.json()).error).toMatch(/only while workers are off/);
  const renamed = await request.put(API, { headers: ADMIN_AUTH, data: { description: "Named by a token while workers run" } });
  expect(renamed.status(), await renamed.text()).toBe(200);
  expect(await project(request)).toMatchObject({ repositoryUrl: before.repositoryUrl, repositories: before.repositories });

  const person = await personSignedIn(playwright.request, baseURL);
  const byPerson = await person.put(API, { headers: SAME_ORIGIN, data: { repositoryUrl: "https://github.com/acme/by-person" } });
  expect(byPerson.status(), await byPerson.text()).toBe(200);
  const off = await person.put(API, { headers: SAME_ORIGIN, data: { worker: { enabled: false } } });
  expect(off.status(), await off.text()).toBe(200);
  await person.dispose();

  const whileOff = await request.put(API, { headers: ADMIN_AUTH, data: { repositoryUrl: "https://github.com/acme/by-token" } });
  expect(whileOff.status(), await whileOff.text()).toBe(200);
  expect((await project(request)).repositoryUrl).toBe("https://github.com/acme/by-token");
});
