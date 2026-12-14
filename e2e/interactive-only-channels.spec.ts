import { test, expect, type APIRequestContext } from "@playwright/test";
import { WEBHOOK_RECEIVER_URL } from "../playwright.config";
import { ADMIN_AUTH, SAME_ORIGIN, signInApi } from "./api";
import { ADMIN_PASSWORD, ADMIN_USERNAME, PROJECT_KEY, seed } from "./seed";

/**
 * BP-1151. An API token read off a worker's disk could point a project webhook or the team chat
 * channel anywhere, or mint a second token, and each of those outlived revoking the first. All
 * three writes are now a person's; removing one is still open to a token, because it only narrows.
 */

const API = `/api/projects/${PROJECT_KEY}`;
const REFUSED = { error: "Interactive session required" };

const WRITES = [
  { name: "a project webhook", path: `${API}/webhooks`, data: { url: `${WEBHOOK_RECEIVER_URL}/bp-1151`, events: ["task_created"] } },
  { name: "the team chat channel", path: `${API}/notifications`, data: { type: "slack", name: "Team", webhookUrl: `${WEBHOOK_RECEIVER_URL}/bp-1151-chat` } },
  { name: "a new API token", path: "/api/tokens", data: { name: "minted by a token" } },
];

async function stored(request: APIRequestContext) {
  const project = await request.get(API, { headers: ADMIN_AUTH });
  expect(project.status(), await project.text()).toBe(200);
  const tokens = await request.get("/api/tokens", { headers: ADMIN_AUTH });
  expect(tokens.status(), await tokens.text()).toBe(200);
  const { webhooks, notificationChannels } = await project.json();
  return { webhooks: webhooks.length, channels: notificationChannels.length, tokens: (await tokens.json()).length };
}

test.beforeEach(seed);

test("a token cannot open a channel that outlives it, and a signed-in owner still can", async ({ request }) => {
  const before = await stored(request);

  for (const { name, path, data } of WRITES) {
    const refused = await request.post(path, { headers: ADMIN_AUTH, data });
    expect(refused.status(), name).toBe(403);
    expect(await refused.json(), name).toEqual(REFUSED);
  }
  expect(await stored(request)).toEqual(before);

  await signInApi(request, ADMIN_USERNAME, ADMIN_PASSWORD);
  for (const { name, path, data } of WRITES) {
    const made = await request.post(path, { headers: SAME_ORIGIN, data });
    expect(made.status(), `${name}: ${await made.text()}`).toBe(201);
  }
  const after = await stored(request);
  expect(after).toEqual({ webhooks: before.webhooks + 1, channels: before.channels + 1, tokens: before.tokens + 1 });
});

test("a token may still remove the webhook a person made", async ({ request }) => {
  await signInApi(request, ADMIN_USERNAME, ADMIN_PASSWORD);
  const made = await request.post(`${API}/webhooks`, { headers: SAME_ORIGIN, data: WRITES[0].data });
  expect(made.status(), await made.text()).toBe(201);
  const webhookId = (await (await request.get(API, { headers: ADMIN_AUTH })).json()).webhooks[0]._id;

  const renamed = await request.put(`${API}/webhooks`, { headers: ADMIN_AUTH, data: { webhookId, events: ["task_updated"] } });
  expect(renamed.status()).toBe(403);

  const removed = await request.delete(`${API}/webhooks`, { headers: ADMIN_AUTH, data: { webhookId } });
  expect(removed.status(), await removed.text()).toBe(200);
  expect((await (await request.get(API, { headers: ADMIN_AUTH })).json()).webhooks).toEqual([]);
});
