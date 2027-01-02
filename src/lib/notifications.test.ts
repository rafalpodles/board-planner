import { Types } from "mongoose";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const TEST_ORGANISATION = new Types.ObjectId("000000000000000000000001");


const KEY = "b".repeat(64);
const OTHER_KEY = "c".repeat(64);
process.env.ENCRYPTION_KEY = KEY;

const findOne = vi.fn();
const safeFetch = vi.fn((url: string, init?: RequestInit, options?: unknown) => {
  void url;
  void init;
  void options;
  return Promise.resolve(new Response("ok"));
});

vi.mock("@/models/project", () => ({ Project: { findOne } }));
vi.mock("./safe-fetch", () => ({ safeFetch }));

const { dispatchNotifications } = await import("./notifications");
const { scopedToDefaultOrganisation } = await import("@/lib/db-scope");
const { encryptSecret, isEncryptedSecret } = await import("./encryption");
const { WEBHOOK_DESTINATION } = await import("./url-validation");

const PAYLOAD = { project: { key: "BP", name: "Board" }, task: { taskKey: "BP-1", title: "T", status: "todo" } };

function projectWith(...urls: string[]) {
  channelsOf("slack", ["task_created"], ...urls);
}

function channelsOf(type: "slack" | "discord", events: string[], ...urls: string[]) {
  storedChannels(type, events, ...urls.map((url) => (isEncryptedSecret(url) ? url : encryptSecret(url, TEST_ORGANISATION))));
}

function storedChannels(type: "slack" | "discord", events: string[], ...urls: string[]) {
  findOne.mockReturnValue({
    lean: () =>
      Promise.resolve({
        notificationChannels: urls.map((webhookUrl, i) => ({
          type,
          name: `Channel ${i}`,
          webhookUrl,
          events,
          enabled: true,
        })),
      }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.PUBLIC_ORIGIN = "https://board.example.org";
  process.env.ENCRYPTION_KEY = KEY;
  delete process.env.ENCRYPTION_KEYS_OLD;
});

afterEach(() => {
  delete process.env.PUBLIC_ORIGIN;
  delete process.env.NEXT_PUBLIC_APP_URL;
  delete process.env.RAILWAY_PUBLIC_DOMAIN;
  process.env.ENCRYPTION_KEY = KEY;
  delete process.env.ENCRYPTION_KEYS_OLD;
  // Restored here rather than at the end of a test body: an assertion above that line throws and
  // leaves console.error mocked for the rest of the file
  vi.restoreAllMocks();
});

describe("dispatchNotifications", () => {
  // BP-372
  it("posts to the URL a stored ciphertext decrypts to, not to the ciphertext", async () => {
    projectWith(encryptSecret("https://hooks.slack.com/services/T/B/secret", TEST_ORGANISATION));

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_created", PAYLOAD);

    expect(safeFetch).toHaveBeenCalledTimes(1);
    expect(safeFetch.mock.calls[0][0]).toBe("https://hooks.slack.com/services/T/B/secret");
  });

  it("posts nothing to a plaintext URL, which is no longer a stored secret", async () => {
    storedChannels("slack", ["task_created"], "https://hooks.slack.com/services/T/B/legacy");

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_created", PAYLOAD);

    expect(safeFetch).not.toHaveBeenCalled();
  });

  it("reads a value written by a retired key", async () => {
    const written = encryptSecret("https://hooks.slack.com/services/T/B/rotated", TEST_ORGANISATION);
    process.env.ENCRYPTION_KEYS_OLD = KEY;
    process.env.ENCRYPTION_KEY = OTHER_KEY;
    projectWith(written);

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_created", PAYLOAD);

    expect(safeFetch.mock.calls[0][0]).toBe("https://hooks.slack.com/services/T/B/rotated");
  });

  // Skipping is per channel: an unreadable one must not take the rest of the board's channels
  // down with it, which is what letting decryptSecret throw into the outer catch would do
  it("skips only the channel whose URL no configured key can read, and names it", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const lost = encryptSecret("https://hooks.slack.com/services/T/B/lost", TEST_ORGANISATION);
    process.env.ENCRYPTION_KEYS_OLD = OTHER_KEY;
    process.env.ENCRYPTION_KEY = OTHER_KEY;
    projectWith(lost, encryptSecret("https://hooks.slack.com/services/T/B/readable", TEST_ORGANISATION));

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_created", PAYLOAD);

    expect(safeFetch).toHaveBeenCalledTimes(1);
    expect(safeFetch.mock.calls[0][0]).toBe("https://hooks.slack.com/services/T/B/readable");

    // Which one went quiet, not just that something did: with a dozen boards, a bare
    // "could not be decrypted" names no row to go and fix
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("p1"));
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("Channel 0"));
    expect(logged).not.toHaveBeenCalledWith(expect.stringContaining("Channel 1"));
    expect(logged).toHaveBeenCalledTimes(1);
  });

  it("still refuses a decrypted URL the allowlist rejects", async () => {
    projectWith(encryptSecret("http://127.0.0.1/internal", TEST_ORGANISATION));

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_created", PAYLOAD);

    expect(safeFetch).not.toHaveBeenCalled();
  });
});

// BP-426: the shared channel is posted to a room by anyone who can create a task or comment
describe("dispatchNotifications — markup in what members write", () => {
  const PHISH = "<https://phish.example|Reset your password>";
  const sentBody = () => JSON.parse(String(safeFetch.mock.calls[0][1]?.body));

  it("sends a Slack link in a task title as text, not as a link", async () => {
    channelsOf("slack", ["task_created"], "https://hooks.slack.com/services/T/B/x");

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_created", {
      project: { key: "BP", name: "Board" },
      task: { taskKey: "BP-1", title: `Fix login ${PHISH}`, status: "todo" },
    });

    const text = JSON.stringify(sentBody());
    expect(text).not.toContain("<https://phish.example");
    expect(text).toContain("&lt;https://phish.example|Reset your password&gt;");
    // The task link the message exists to carry still works
    expect(text).toContain("<https://board.example.org/projects/BP/tasks/BP-1|BP-1>");
  });

  it("sends a Slack link in a comment body as text", async () => {
    channelsOf("slack", ["comment_added"], "https://hooks.slack.com/services/T/B/x");

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "comment_added", {
      ...PAYLOAD,
      data: { commentBody: `see ${PHISH}`, author: "anna" },
    });

    const text = JSON.stringify(sentBody());
    expect(text).not.toContain("<https://phish.example");
    expect(text).toContain("see &lt;https://phish.example|Reset your password&gt;");
  });

  // BP-942
  it("names the PM as an AI in the team chat, on Slack and Discord, and a person plainly", async () => {
    channelsOf("slack", ["comment_added"], "https://hooks.slack.com/services/T/B/x");
    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "comment_added", {
      ...PAYLOAD,
      data: { commentBody: "Split it", author: "pm" },
    });
    expect(JSON.stringify(sentBody())).toContain("*By:* pm (AI)");

    safeFetch.mockClear();
    channelsOf("discord", ["comment_added"], "https://discord.com/api/webhooks/1/x");
    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "comment_added", {
      ...PAYLOAD,
      data: { commentBody: "Split it", author: "pm" },
    });
    expect(sentBody().embeds[0].fields[0]).toMatchObject({ name: "Author", value: "pm \\(AI\\)" });

    safeFetch.mockClear();
    channelsOf("discord", ["comment_added"], "https://discord.com/api/webhooks/1/x");
    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "comment_added", {
      ...PAYLOAD,
      data: { commentBody: "Split it", author: "anna" },
    });
    expect(sentBody().embeds[0].fields[0]).toMatchObject({ name: "Author", value: "anna" });
  });

  it("does not let a Discord comment ping the room or forge markdown", async () => {
    channelsOf("discord", ["comment_added"], "https://discord.com/api/webhooks/1/x");

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "comment_added", {
      ...PAYLOAD,
      data: { commentBody: "@everyone **URGENT** [reset](https://phish.example)", author: "anna" },
    });

    const sent = sentBody();
    expect(sent.allowed_mentions).toEqual({ parse: [] });
    expect(sent.embeds[0].description).toBe(
      "@everyone \\*\\*URGENT\\*\\* \\[reset\\]\\(https://phish.example\\)"
    );
  });

  it("escapes a Discord task title and cuts a long comment before escaping it", async () => {
    channelsOf("discord", ["task_created", "comment_added"], "https://discord.com/api/webhooks/1/x");

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_created", {
      project: { key: "BP", name: "Board" },
      task: { taskKey: "BP-1", title: "# Headline **bold**", status: "todo" },
    });
    expect(sentBody().embeds[0].description).toBe("\\# Headline \\*\\*bold\\*\\*");
    expect(sentBody().allowed_mentions).toEqual({ parse: [] });

    safeFetch.mockClear();
    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "comment_added", {
      ...PAYLOAD,
      data: { commentBody: `${"a".repeat(199)}*tail`, author: "anna" },
    });
    // The 200th character is the `*`, so an escape added after the cut would leave `\` dangling
    expect(sentBody().embeds[0].description).toBe(`${"a".repeat(199)}\\*...`);
  });
});

describe("dispatchNotifications — every value and every event", () => {
  const sentBody = (n = 0) => JSON.parse(String(safeFetch.mock.calls[n][1]?.body));

  it("escapes the project, the old column, the author and the key on Slack", async () => {
    channelsOf("slack", ["status_changed", "comment_added"], "https://hooks.slack.com/services/T/B/x");

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "status_changed", {
      project: { key: "B|P", name: "<!channel> Board" },
      task: { taskKey: "BP-1", title: "T", status: "todo" },
      data: { oldStatus: "<@U123> column" },
    });
    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "comment_added", {
      project: { key: "BP", name: "Board" },
      task: { taskKey: "BP-1", title: "T", status: "todo" },
      data: { commentBody: "x", author: "<https://phish.example|admin>" },
    });

    const status = JSON.stringify(sentBody(0));
    expect(status).not.toContain("<!channel>");
    expect(status).not.toContain("<@U123>");
    expect(status).toContain("/projects/B%7CP/tasks/BP-1|BP-1>");
    const comment = JSON.stringify(sentBody(1));
    expect(comment).not.toContain("<https://phish.example");
  });

  // BP-1278
  it("says who stopped a run, escaped, on Slack and Discord", async () => {
    const stopped = { ...PAYLOAD, data: { oldStatus: "doing", newStatus: "checking", runStoppedBy: "Ann <!channel> *Lee*" } };
    channelsOf("slack", ["status_changed"], "https://hooks.slack.com/services/T/B/x");
    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "status_changed", stopped);
    channelsOf("discord", ["status_changed"], "https://discord.com/api/webhooks/1/x");
    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "status_changed", stopped);

    expect(JSON.stringify(sentBody(0))).toContain("Run stopped by Ann &lt;!channel&gt;");
    expect(sentBody(1).embeds[0].title).toMatch(/^Run stopped by Ann .*\\\*Lee\\\*: /);
  });

  // The sentence is composed server-side and is the whole of what these two events say, so a
  // formatter that drops `data.summary` posts a message with no content at all.
  it("posts the link sentence to Slack for both directions", async () => {
    channelsOf("slack", ["task_linked", "task_unlinked"], "https://hooks.slack.com/services/T/B/x");

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_linked", {
      ...PAYLOAD,
      data: { summary: "rafal made BP-1 the parent of BP-2", relatedTaskKey: "BP-2" },
    });
    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_unlinked", {
      ...PAYLOAD,
      data: { summary: "rafal removed BP-2 from BP-1's children", relatedTaskKey: "BP-2" },
    });

    const linked = JSON.stringify(sentBody(0));
    expect(linked).toContain("Tasks linked in Board");
    expect(linked).toContain("rafal made BP-1 the parent of BP-2");
    const unlinked = JSON.stringify(sentBody(1));
    expect(unlinked).toContain("Link removed in Board");
    expect(unlinked).toContain("rafal removed BP-2 from BP-1");
  });

  it("posts the link sentence to Discord, with the other end as a field", async () => {
    channelsOf("discord", ["task_linked"], "https://discord.com/api/webhooks/1/x");

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_linked", {
      ...PAYLOAD,
      data: { summary: "rafal linked BP-1 to BP-2", relatedTaskKey: "BP-2" },
    });

    const embed = sentBody(0).embeds[0];
    expect(embed.title).toBe("Tasks linked: BP-1");
    expect(embed.description).toBe("rafal linked BP-1 to BP-2");
    expect(embed.fields).toContainEqual({ name: "Related", value: "BP-2", inline: true });
  });

  // The escaping the rest of this block exists for, on the one field these two events add
  it("escapes the summary rather than posting it as markup", async () => {
    channelsOf("slack", ["task_linked"], "https://hooks.slack.com/services/T/B/x");

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_linked", {
      ...PAYLOAD,
      data: { summary: "<!channel> linked BP-1 to BP-2", relatedTaskKey: "BP-2" },
    });

    expect(JSON.stringify(sentBody(0))).not.toContain("<!channel>");
  });

  it("escapes the author on Discord", async () => {
    channelsOf("discord", ["comment_added"], "https://discord.com/api/webhooks/1/x");

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "comment_added", {
      ...PAYLOAD,
      data: { commentBody: "x", author: "**admin**" },
    });

    expect(sentBody().embeds[0].fields[0].value).toBe("\\*\\*admin\\*\\*");
  });

  it.each(["task_created", "status_changed", "comment_added"])(
    "refuses mentions on a Discord %s message",
    async (event) => {
      channelsOf("discord", [event], "https://discord.com/api/webhooks/1/x");

      await dispatchNotifications(scopedToDefaultOrganisation(), "p1", event as never, { ...PAYLOAD, data: { oldStatus: "todo", commentBody: "x" } });

      expect(sentBody().allowed_mentions).toEqual({ parse: [] });
    }
  );

  // BP-323: a project with many channels opened a request to every one at once
  it("has at most four channel deliveries in flight at once", async () => {
    const landers: ((r: Response) => void)[] = [];
    safeFetch.mockImplementation(() => new Promise<Response>((resolve) => landers.push(resolve)));
    channelsOf("slack", ["task_created"], ...Array.from({ length: 9 }, (_, i) => `https://hooks.slack.com/services/T/B/${i}`));

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_created", PAYLOAD);
    await vi.waitFor(() => expect(safeFetch).toHaveBeenCalledTimes(4));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(safeFetch).toHaveBeenCalledTimes(4);

    landers.shift()!(new Response("ok"));
    await vi.waitFor(() => expect(safeFetch).toHaveBeenCalledTimes(5));
    safeFetch.mockImplementation(() => Promise.resolve(new Response("ok")));
  });
});

// BP-472: `active` is computed by `ch.enabled && ch.events.includes(event)` — each half of that
// filter needs its own case, or a mutation that drops either side of the `&&` still passes.
describe("dispatchNotifications — which channels are eligible", () => {
  function channels(...rows: { enabled: boolean; events: string[]; name: string }[]) {
    findOne.mockReturnValue({
      lean: () =>
        Promise.resolve({
          notificationChannels: rows.map((row, i) => ({
            type: "slack",
            name: row.name,
            webhookUrl: encryptSecret(`https://hooks.slack.com/services/T/B/${i}`, TEST_ORGANISATION),
            events: row.events,
            enabled: row.enabled,
          })),
        }),
    });
  }

  it("skips a disabled channel even when it is subscribed to the event", async () => {
    channels({ enabled: false, events: ["task_created"], name: "Disabled" });

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_created", PAYLOAD);

    expect(safeFetch).not.toHaveBeenCalled();
  });

  it("skips a channel not subscribed to the event even when it is enabled", async () => {
    channels({ enabled: true, events: ["task_moved"], name: "Wrong event" });

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_created", PAYLOAD);

    expect(safeFetch).not.toHaveBeenCalled();
  });

  it("delivers to an enabled channel subscribed to the event, alongside ones that are not", async () => {
    channels(
      { enabled: false, events: ["task_created"], name: "Disabled" },
      { enabled: true, events: ["task_moved"], name: "Wrong event" },
      { enabled: true, events: ["task_created"], name: "Eligible" }
    );

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_created", PAYLOAD);

    expect(safeFetch).toHaveBeenCalledTimes(1);
    expect(safeFetch.mock.calls[0][0]).toBe("https://hooks.slack.com/services/T/B/2");
  });
});

describe("where a project channel message may go", () => {
  it("fetches with the webhook destination rule", async () => {
    projectWith(encryptSecret("https://hooks.slack.com/services/T/B/secret", TEST_ORGANISATION));

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_created", PAYLOAD);

    await vi.waitFor(() => expect(safeFetch).toHaveBeenCalledTimes(1));
    expect(safeFetch.mock.calls[0][2]).toBe(WEBHOOK_DESTINATION);
  });
});

// BP-766. A published image is built once for every self-hoster, so the link a room receives is
// this instance's runtime origin; a build-time NEXT_PUBLIC_APP_URL would be the same for all of them
describe("where a project channel message links to", () => {
  const sentBody = () => JSON.parse(String(safeFetch.mock.calls[0][1]?.body));

  it("links Slack to PUBLIC_ORIGIN, not to NEXT_PUBLIC_APP_URL", async () => {
    process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
    channelsOf("slack", ["task_created"], "https://hooks.slack.com/services/T/B/x");

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_created", PAYLOAD);

    expect(sentBody().blocks[0].text.text).toBe(
      "*New task created in Board*\n<https://board.example.org/projects/BP/tasks/BP-1|BP-1> T"
    );
  });

  it("links Discord to PUBLIC_ORIGIN", async () => {
    channelsOf("discord", ["task_created"], "https://discord.com/api/webhooks/1/x");

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_created", PAYLOAD);

    expect(sentBody().embeds[0].url).toBe("https://board.example.org/projects/BP/tasks/BP-1");
  });

  it("names the task without a link when this instance's origin is not configured", async () => {
    delete process.env.PUBLIC_ORIGIN;
    process.env.NEXT_PUBLIC_APP_URL = "http://localhost:3000";
    process.env.RAILWAY_PUBLIC_DOMAIN = "stale.up.railway.app";
    channelsOf("slack", ["task_created"], "https://hooks.slack.com/services/T/B/x");

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_created", PAYLOAD);

    expect(sentBody().blocks[0].text.text).toBe("*New task created in Board*\nBP-1 T");
  });

  it("sends a Discord embed with no url rather than an empty one", async () => {
    delete process.env.PUBLIC_ORIGIN;
    channelsOf("discord", ["task_created"], "https://discord.com/api/webhooks/1/x");

    await dispatchNotifications(scopedToDefaultOrganisation(), "p1", "task_created", PAYLOAD);

    expect(sentBody().embeds[0]).not.toHaveProperty("url");
    expect(sentBody().embeds[0].title).toBe("New task: BP-1");
  });
});
