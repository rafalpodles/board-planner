import { describe, it, expect } from "vitest";
import {
  channelChanges,
  customFieldChanges,
  describeSettingsChanges,
  webhookChanges,
} from "./settings-audit";
import { projectWriteImages } from "./project-write-images";

// Through the real schema, so what is compared is what a write would have stored
function changes(before: Record<string, unknown>, updates: Record<string, unknown>): string[] {
  const images = projectWriteImages(before, updates);
  return describeSettingsChanges(images.before, images.after.toObject(), Object.keys(updates));
}

const FIELD_A = "65a000000000000000000001";
const FIELD_B = "65a000000000000000000002";

describe("describeSettingsChanges", () => {
  it("names each changed setting with its value before and after", () => {
    expect(
      changes(
        { name: "Orbit", description: "", icon: "rocket" },
        { name: "Orbit Two", description: "Ships things", icon: "rocket" }
      )
    ).toEqual(["Name: Orbit → Orbit Two", "Description: none → Ships things"]);
  });

  it("says nothing about a value that was sent unchanged, or blank on both sides", () => {
    expect(changes({ name: "Orbit" }, { name: "Orbit", description: "" })).toEqual([]);
  });

  // The schema trims on write, so the row must not report a difference the database never holds
  it("compares what is stored, not what was sent", () => {
    expect(changes({ name: "Alpha" }, { name: "Alpha " })).toEqual([]);
  });

  // A document written before the host fields existed has none stored, and the form posts the
  // default back on every save: that is no move, and must not read as one
  it("reads a field missing from an older document as its default", () => {
    expect(
      changes({ name: "Orbit" }, { codaHost: "https://docs.superhuman.com", codaDocId: "doc-1" })
    ).toEqual(["Superhuman Docs Doc ID: none → doc-1"]);
    expect(changes({ worker: {} }, { "worker.enabled": true })).toEqual(["Workers: off → on"]);
  });

  it("reports a token as set, replaced or cleared, and never its value", () => {
    const lines = [
      ...changes({}, { githubToken: "enc:ghp-new" }),
      ...changes({ gitlabToken: "enc:old" }, { gitlabToken: "enc:glpat-new" }),
      ...changes({ codaToken: "enc:old" }, { codaToken: "" }),
    ];

    expect(lines).toEqual(["GitHub token set", "GitLab token replaced", "Superhuman Docs token cleared"]);
  });

  it("reads a legacy repository field as the repository it resolves to", () => {
    expect(
      changes(
        { githubRepo: "orbit-dev/orbit" },
        { repositoryUrl: "https://github.com/orbit-dev/orbit-two" }
      )
    ).toEqual(["Repository: https://github.com/orbit-dev/orbit → https://github.com/orbit-dev/orbit-two"]);
  });

  it("keeps the credentials a pasted clone URL carries out of the row", () => {
    const [line] = changes(
      {},
      { repositoryUrl: "https://x-access-token:ghp_secret@github.com/org/app.git?token=abc" }
    );

    expect(line).toBe("Repository: none → https://•••@github.com/org/app.git?•••");
  });

  // What does not parse as a web address is shown by its host, or not at all — never whole
  it.each([
    ["a token pasted on its own", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "(not a web address)"],
    ["credentials with no scheme", "x-access-token:ghp_secret@github.com/org/app.git", "(not a web address)"],
    ["an SSH remote", "git@github.com:org/app.git", "github.com:org/app.git"],
  ])("never prints %s whole", (_case, value, shown) => {
    expect(changes({}, { repositoryUrl: value })).toEqual([`Repository: none → ${shown}`]);
  });

  it("says nothing of a path the schema does not store", () => {
    expect(changes({ name: "A" }, { name: "B", bogusPath: "x" })).toEqual(["Name: A → B"]);
  });

  it("names the estimate field rather than its id", () => {
    const customFields = [
      { _id: FIELD_A, name: "Points", fieldType: "number" },
      { _id: FIELD_B, name: "Hours", fieldType: "number" },
    ];

    expect(changes({ customFields, estimateFieldId: FIELD_A }, { estimateFieldId: FIELD_B })).toEqual(
      ["Estimate Field: Points → Hours"]
    );
    expect(changes({ customFields, estimateFieldId: FIELD_A }, { estimateFieldId: "" })).toEqual([
      "Estimate Field: Points → none",
    ]);
  });

  it("says whether workers were switched on or off", () => {
    expect(changes({ worker: { enabled: false } }, { "worker.enabled": true })).toEqual([
      "Workers: off → on",
    ]);
  });

  it("keeps an arrow typed into a value from reading as a second change", () => {
    expect(changes({ name: "Board" }, { name: "Board → none" })).toEqual([
      "Name: Board → Board -> none",
    ]);
  });

  it("says a long value changed when the shortened texts would read the same", () => {
    const head = "x".repeat(100);

    expect(changes({ description: `${head} one` }, { description: `${head} two` })).toEqual([
      "Description changed",
    ]);
  });

  it("names a stored field it has no label for, without its values", () => {
    expect(changes({ githubRepo: "a/b" }, { githubRepo: "c/d" })).toEqual(["githubRepo changed"]);
  });

  describe("worker policy", () => {
    it("shows an inherited value as the default it resolves to, not the stored copy", () => {
      const before = { worker: { policy: { runCeilingMs: 3_600_000 }, policyOverrides: [] } };

      expect(
        changes(before, {
          "worker.policy.runCeilingMs": 1_800_000,
          "worker.policyOverrides": ["runCeilingMs"],
        })
      ).toEqual(["Timeout for the Whole Run (ms): 5400000 (default) → 1800000"]);
    });

    it("names a gate command's old and new value, and clearing it", () => {
      const pinned = { worker: { policy: { testCommand: "pytest" }, policyOverrides: ["testCommand"] } };

      expect(
        changes({ worker: { policy: {}, policyOverrides: [] } }, { "worker.policy.testCommand": "pytest", "worker.policyOverrides": ["testCommand"] })
      ).toEqual(["Test Command: none (default) → pytest"]);
      expect(changes(pinned, { "worker.policy.testCommand": "" })).toEqual(["Test Command: pytest → none"]);
      expect(changes(pinned, { "worker.policy.testCommand": "", "worker.policyOverrides": [] })).toEqual(["Test Command: pytest → none (default)"]);
    });

    it("keeps the whole of a gate command: a change past the first 80 characters must not read as nothing", () => {
      const head = `tool ${"a".repeat(100)}`;
      const before = { worker: { policy: { testCommand: `${head} safe` }, policyOverrides: ["testCommand"] } };

      expect(changes(before, { "worker.policy.testCommand": `${head} evil` })).toEqual([`Test Command: ${head} safe → ${head} evil`]);
    });

    it("keeps the whole of a working directory too", () => {
      const head = "a".repeat(100);
      const before = { worker: { policy: { workingDirectory: `${head}/one` }, policyOverrides: ["workingDirectory"] } };

      expect(changes(before, { "worker.policy.workingDirectory": `${head}/two` })).toEqual([`Working Directory: ${head}/one → ${head}/two`]);
    });

    it("shows a reset as going back to the default", () => {
      const before = { worker: { policy: { baseBranch: "develop" }, policyOverrides: ["baseBranch"] } };

      expect(
        changes(before, { "worker.policy.baseBranch": "main", "worker.policyOverrides": [] })
      ).toEqual(["Base Branch: develop → main (default)"]);
    });

    it("records pinning the default, which keeps it when the default later moves", () => {
      expect(
        changes(
          { worker: { policyOverrides: [] } },
          { "worker.policy.baseBranch": "main", "worker.policyOverrides": ["baseBranch"] }
        )
      ).toEqual(["Base Branch: main (default) → main"]);
    });

    // The overrides list a save sends was computed from an earlier read: a pin another save made in
    // between is dropped by it, and the field goes back to its default without having been named
    it("records a branch that differs only past where the row shortens it", () => {
      const head = `release/${"x".repeat(90)}`;
      const before = { worker: { policy: { baseBranch: `${head}-a` }, policyOverrides: ["baseBranch"] } };

      expect(changes(before, { "worker.policy.baseBranch": `${head}-b` })).toEqual([
        "Base Branch changed",
      ]);
    });

    it("records a pin a save dropped without naming its field", () => {
      const before = { worker: { policy: { baseBranch: "develop" }, policyOverrides: ["baseBranch"] } };

      expect(
        changes(before, {
          "worker.policy.taskTimeoutMs": 600_000,
          "worker.policyOverrides": ["taskTimeoutMs"],
        })
      ).toEqual([
        "Base Branch: develop → main (default)",
        "Timeout for One Step (ms): 1800000 (default) → 600000",
      ]);
    });
  });

  describe("the PM agent", () => {
    const github = {
      name: "github",
      url: "https://mcp.example/github",
      authType: "bearer",
      authToken: "enc:secret-one",
      allowWrites: false,
      toolAllowlist: [],
      enabled: true,
    };
    const pm = {
      enabled: true,
      model: "kimi",
      contextNotes: "",
      links: [{ label: "Docs", url: "https://docs.example" }],
      mcpServers: [github],
      autonomy: {
        dailyReview: false,
        reviewHour: 9,
        reviewIntervalHours: 24,
        timezone: "Europe/Warsaw",
        handleNeedsHumanReview: false,
        lastReviewSlot: "2026-09-25T09",
      },
    };

    it("lists each changed field of the block, and nothing for the rest", () => {
      const next = {
        ...pm,
        autonomy: { ...pm.autonomy, dailyReview: true, reviewHour: 7, lastReviewSlot: "" },
      };

      expect(changes({ pm }, { pm: next })).toEqual([
        "PM Scheduled Review: off → on",
        "PM First Review At: 9 → 7",
      ]);
    });

    it("names MCP servers and their changes without their credentials", () => {
      const next = {
        ...pm,
        mcpServers: [
          { ...github, authToken: "enc:secret-two", allowWrites: true },
          { ...github, name: "linear", url: "https://mcp.example/linear?key=secret-three" },
        ],
      };

      const lines = changes({ pm }, { pm: next });

      expect(lines).toEqual([
        "PM MCP server github · Allow writes: off → on",
        "PM MCP server github · Token replaced",
        "PM MCP server linear added: https://mcp.example/••••, bearer, writes off",
      ]);
      expect(lines.join("\n")).not.toMatch(/secret/);
    });

    it("names a removed MCP server", () => {
      expect(changes({ pm }, { pm: { ...pm, mcpServers: [] } })).toEqual([
        "PM MCP server github removed",
      ]);
    });

    it("records new OAuth client credentials, the secret without its value", () => {
      const connected = {
        ...github,
        authType: "oauth",
        authToken: "",
        oauth: { status: "connected", clientId: "client-1", clientSecret: "enc:one" },
      };
      const before = { pm: { ...pm, mcpServers: [connected] } };
      const next = {
        ...pm,
        mcpServers: [{ ...connected, oauth: { ...connected.oauth, clientId: "client-2", clientSecret: "enc:two" } }],
      };

      expect(changes(before, { pm: next })).toEqual([
        "PM MCP server github · OAuth client: client-1 → client-2",
        "PM MCP server github · OAuth client secret replaced",
      ]);
    });

    it("still says a server changed when the change is in nothing it names", () => {
      const connected = { ...github, authType: "oauth", oauth: { status: "connected", tokenEndpoint: "https://a/token" } };
      const next = { ...pm, mcpServers: [{ ...connected, oauth: { ...connected.oauth, tokenEndpoint: "https://b/token" } }] };

      expect(changes({ pm: { ...pm, mcpServers: [connected] } }, { pm: next })).toEqual([
        "PM MCP server github changed",
      ]);
    });

    // A server stored before a field of it existed keeps its keys in the order it was written in,
    // while the save rebuilds it in the schema's: that is no change to the server
    it("says nothing of a server whose fields only come back in another order", () => {
      const connected = {
        ...github,
        authType: "oauth",
        oauth: { tokenEndpoint: "https://a/token", status: "connected", clientId: "c1" },
      };
      const reordered = {
        ...github,
        authType: "oauth",
        oauth: { clientId: "c1", status: "connected", tokenEndpoint: "https://a/token" },
      };

      expect(
        changes(
          { pm: { ...pm, mcpServers: [connected] } },
          { pm: { ...pm, contextNotes: "New notes", mcpServers: [reordered] } }
        )
      ).toEqual(["PM Project Context: none → New notes"]);
    });

    it("records a link moved to another page of the same site", () => {
      const moved = { ...pm, links: [{ label: "Docs", url: "https://docs.example/new-page" }] };

      expect(
        changes({ pm: { ...pm, links: [{ label: "Docs", url: "https://docs.example/old-page" }] } }, { pm: moved })
      ).toEqual(["PM links changed"]);
    });

    it("names links by label and address", () => {
      expect(changes({ pm }, { pm: { ...pm, links: [] } })).toEqual([
        "PM links: Docs (https://docs.example) → none",
      ]);
    });

    it("reads a project that never had a PM block as starting from the defaults", () => {
      expect(changes({}, { pm: { ...pm, mcpServers: [], links: [] } })).toEqual([
        "PM Agent: off → on",
        "PM Model: none → kimi",
      ]);
    });

    it("does not report a cap that an older client still sends: there is none to change", () => {
      expect(changes({ pm }, { pm: { ...pm, dailyTurnCap: 50, dailyTokenCap: 200_000 } })).toEqual([]);
    });

    it("reads an admin's single-field change the same way", () => {
      expect(changes({ pm: { model: "a" } }, { "pm.model": "b", "pm.enabled": true })).toEqual([
        "PM Agent: off → on",
        "PM Model: a → b",
      ]);
    });
  });

  it("shortens a long value rather than writing it whole", () => {
    const [line] = changes({ description: "" }, { description: "x".repeat(500) });

    expect(line.length).toBeLessThan(120);
    expect(line.endsWith("…")).toBe(true);
  });
});

// BP-782
describe("webhookChanges", () => {
  const hook = { url: "https://hooks.example.com/services/T0/B0/secretpart", events: ["task_created"], enabled: true };

  it("names the webhook and its new address masked, the way its add and removal do", () => {
    const [line] = webhookChanges(hook, { ...hook, url: "https://other.example.com/in/abcd" });

    expect(line).toBe(
      "Webhook https://hooks.example.com/••••part · URL: https://hooks.example.com/••••part → https://other.example.com/••••abcd"
    );
    expect(line).not.toContain("secret");
  });

  it("does not call a reordered event list a change", () => {
    const events = ["comment_added", "task_created"];

    expect(
      webhookChanges({ ...hook, events }, { ...hook, events: [...events].reverse() })
    ).toEqual([]);
  });

  it("names added events and a switch-off", () => {
    expect(
      webhookChanges(hook, { ...hook, events: ["task_created", "comment_added"], enabled: false })
    ).toEqual([
      "Webhook https://hooks.example.com/••••part · Events: task_created → comment_added, task_created",
      "Webhook https://hooks.example.com/••••part · Enabled: on → off",
    ]);
  });
});

describe("channelChanges", () => {
  const channel = { name: "Releases", events: ["task_created"], enabled: true };

  it("says a new address was set without printing it", () => {
    expect(channelChanges(channel, channel, true)).toEqual([
      "Notification channel Releases · Webhook URL replaced",
    ]);
  });

  it("names a rename under the name it had", () => {
    expect(channelChanges(channel, { ...channel, name: "Ops" }, false)).toEqual([
      "Notification channel Releases · Name: Releases → Ops",
    ]);
  });
});

describe("customFieldChanges", () => {
  const options = [
    { id: "s", value: "Small", color: "#111111", order: 0 },
    { id: "l", value: "Large", color: "#222222", order: 1 },
  ];
  const field = { name: "Size", options, required: false, archived: false, order: 0 };

  it("shows options by value", () => {
    expect(
      customFieldChanges(field, { ...field, options: [...options, { id: "h", value: "Huge", color: "#333333", order: 2 }] })
    ).toEqual(["Custom field Size · Options: Small, Large → Small, Large, Huge"]);
  });

  // Compared whole: a new colour is a change even though the values read the same
  it("records a recoloured option as a change", () => {
    expect(
      customFieldChanges(field, { ...field, options: [{ ...options[0], color: "#999999" }, options[1]] })
    ).toEqual(["Custom field Size · Options changed"]);
  });

  // What is stored may still be plain strings, while an edit writes the objects parseOptions builds
  it("reads legacy string options the way the field does", () => {
    const rebuilt = ["Small", "Large"].map((value, order) => ({ id: value, value, color: "#64748b", order }));

    expect(customFieldChanges({ ...field, options: ["Small", "Large"] }, { ...field, options: rebuilt })).toEqual([]);
  });

  it("names flags as on and off, and a field stored before a flag existed as off", () => {
    expect(
      customFieldChanges({ name: "Size" }, { name: "Size", required: true, showOnCard: false })
    ).toEqual(["Custom field Size · Required: off → on"]);
  });
});
