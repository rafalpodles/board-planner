// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import { allowLoopbackIn } from "@/lib/github";
import { readBoundedJson, readBoundedText, safeFetch } from "@/lib/safe-fetch";
import { ConnectorRefusal } from "../sync";

// `NODE_ENV` only, as for GitHub and Superhuman Docs: a deployment never reaches a loopback host
const DESTINATION = { allowLoopback: allowLoopbackIn() };
const REQUEST_TIMEOUT_MS = 20_000;
// Fifty issues, each with a description as long as Jira allows
const MAX_ANSWER_BYTES = 24 * 1024 * 1024;

export const NOT_JIRA = "Jira's answer could not be read. Check that the site address is a Jira Cloud site.";

export interface JiraAccount {
  host: string;
  email: string;
  token: string;
}

export class JiraRefusal extends ConnectorRefusal {
  constructor(
    message: string,
    readonly jiraStatus: number,
    /** What Jira says is wrong with each field, by its own name */
    readonly fieldErrors: Record<string, string> = {},
    readonly reasons: string[] = [],
    readonly retryAfterMs: number | null = null
  ) {
    super(message, 502);
  }
}

const LONGEST_PAUSE_MS = 24 * 60 * 60 * 1000;

function retryAfterMs(response: Response): number | null {
  const seconds = Number(response.headers.get("retry-after"));
  return seconds > 0 ? Math.min(seconds * 1000, LONGEST_PAUSE_MS) : null;
}

function explain(response: Response): string {
  switch (response.status) {
    case 401:
      return "Jira did not accept the account e-mail and API token.";
    case 403:
      return "The Jira account is not allowed to do this.";
    case 429: {
      const wait = retryAfterMs(response);
      return `Jira asked to slow down. Try again in ${wait ? `${Math.ceil(wait / 1000)} seconds` : "a few minutes"}.`;
    }
    default:
      return `Jira answered ${response.status}.`;
  }
}

const MAX_ERROR_BYTES = 16 * 1024;
const MAX_REASON_LENGTH = 200;

async function refusalOf(response: Response): Promise<JiraRefusal> {
  const text = await readBoundedText(response, MAX_ERROR_BYTES);
  console.error(`Jira API ${response.status} ${response.statusText}: ${text.slice(0, 500)}`);
  let said: { errorMessages?: unknown; errors?: unknown } | null = null;
  try {
    said = JSON.parse(text);
  } catch {
    // A proxy in front of Jira answers in HTML
  }
  const readable = (value: unknown) => String(value).slice(0, MAX_REASON_LENGTH);
  const errors = typeof said?.errors === "object" && said.errors !== null ? Object.entries(said.errors) : [];
  const messages = Array.isArray(said?.errorMessages) ? said.errorMessages : [];
  return new JiraRefusal(
    explain(response),
    response.status,
    Object.fromEntries(errors.map(([field, reason]) => [field, readable(reason)])),
    messages.map(readable),
    retryAfterMs(response)
  );
}

/** No answer that can be read, so nobody knows whether Jira did what it was asked */
export class JiraUnheard extends ConnectorRefusal {}

export async function jiraFetch<T>(
  { host, email, token }: JiraAccount,
  path: string,
  body?: object,
  method: "GET" | "POST" | "PUT" = body ? "POST" : "GET"
): Promise<T> {
  let response: Response;
  try {
    response = await safeFetch(
      `${host}/rest/api/2/${path}`,
      {
        method,
        headers: {
          Authorization: `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`,
          Accept: "application/json",
          ...(body && { "Content-Type": "application/json" }),
        },
        ...(body && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
      DESTINATION
    );
  } catch (err) {
    console.error("Jira could not be reached:", err instanceof Error ? err.message : err);
    throw new JiraUnheard("Jira could not be reached. Check the site address.", 502);
  }
  if (!response.ok) throw await refusalOf(response);
  if (response.status === 204) return undefined as T;
  try {
    return await readBoundedJson<T>(response, MAX_ANSWER_BYTES);
  } catch {
    throw new JiraUnheard(NOT_JIRA, 502);
  }
}
