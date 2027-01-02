import { isSafeTaskKey } from "./decisions.js";
import { cleanUntrusted } from "./quote.js";

/** A task with a question this machine's owner can answer. Never the question: the agent can read the socket this goes to. */
export interface WaitingTask {
  key: string;
  title: string;
}

const MAX_WAITING = 20;
const MAX_TITLE_CHARS = 200;
const MAX_KEY_CHARS = 40;

export function parseWaiting(value: unknown): WaitingTask[] {
  if (!Array.isArray(value)) return [];
  return value
    .flatMap((entry) => {
      const { key, title } = (entry ?? {}) as Record<string, unknown>;
      if (typeof key !== "string" || key.length > MAX_KEY_CHARS || !isSafeTaskKey(key)) return [];
      return [{ key, title: typeof title === "string" ? oneLine(title) : "" }];
    })
    .slice(0, MAX_WAITING);
}

function oneLine(title: string): string {
  const clean = cleanUntrusted(title.slice(0, 4 * MAX_TITLE_CHARS).replace(/\s+/g, " "));
  return [...clean].slice(0, MAX_TITLE_CHARS).join("").trim();
}
