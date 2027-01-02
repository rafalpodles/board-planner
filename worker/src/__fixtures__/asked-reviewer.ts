import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexAgent } from "../agents/codex.js";
import { Runner } from "../exec.js";
import { reviewGate } from "../gates/review.js";
import { Gate } from "../types.js";
import { CLAUDE_PATH } from "./tool-paths.js";

const GIT_PATH = "/opt/homebrew/bin/git";
const OK = { code: 0, stderr: "", timedOut: false };

/** The real review gate on a stubbed coding agent that gives `verdict`, with every command line it was started with. */
export function askedReviewer(provider: "claude" | "codex", verdict = { approved: true, reason: "fine" }) {
  const asked: string[] = [];
  const reply =
    provider === "claude"
      ? JSON.stringify({ result: JSON.stringify(verdict) })
      : [{ type: "item.completed", item: { type: "agent_message", text: JSON.stringify(verdict) } }, { type: "turn.completed" }].map((event) => JSON.stringify(event)).join("\n");
  const runner: Runner = {
    run: async (command, args) => {
      if (command === GIT_PATH) return { ...OK, stdout: "" };
      asked.push(args.join("\n"));
      return { ...OK, stdout: reply };
    },
  };
  const home = mkdtempSync(join(tmpdir(), "cp-asked-reviewer-"));
  writeFileSync(join(home, "auth.json"), "{}");
  const agent = provider === "claude" ? CLAUDE_PATH : codexAgent("/opt/homebrew/bin/codex", { sourceHome: home, tmp: home });
  const gate: Gate = reviewGate(runner, GIT_PATH, agent, 5_000, "a-model");
  return { gate, asked, remove: () => rmSync(home, { recursive: true, force: true }) };
}

export const ANSWERED = {
  refused: false,
  askedAt: "2027-01-01T10:00:00.000Z",
  text: "Which database?",
  answers: [{ author: "Anna Nowak", username: "anna", body: "Leave the second criterion out", writtenAt: "2027-01-01T11:00:00.000Z" }],
  olderLeftOut: false,
};

export const ANSWER_AS_ASKED =
  /```\nWhich database\?\n```\n\nSince then[^\n]*\n\n"Anna Nowak" \(username "anna"\) wrote at \S+:\n\n```\nLeave the second criterion out\n```\n\nDiff under review:/;
