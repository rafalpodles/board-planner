// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import { allowLoopbackIn } from "@/lib/github";
import { logUpstreamFailure, readBoundedJson, safeFetch } from "@/lib/safe-fetch";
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
    readonly jiraStatus: number
  ) {
    super(message, 502);
  }
}

function explain(response: Response): string {
  switch (response.status) {
    case 401:
      return "Jira did not accept the account e-mail and API token.";
    case 403:
      return "The Jira account is not allowed to do this.";
    case 429: {
      const seconds = Number(response.headers.get("retry-after"));
      return `Jira asked to slow down. Try again in ${seconds > 0 ? `${Math.ceil(seconds)} seconds` : "a few minutes"}.`;
    }
    default:
      return `Jira answered ${response.status}.`;
  }
}

export async function jiraFetch<T>({ host, email, token }: JiraAccount, path: string, body?: object): Promise<T> {
  let response: Response;
  try {
    response = await safeFetch(
      `${host}/rest/api/2/${path}`,
      {
        method: body ? "POST" : "GET",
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
    throw new ConnectorRefusal("Jira could not be reached. Check the site address.", 502);
  }
  if (!response.ok) {
    await logUpstreamFailure("Jira", response);
    throw new JiraRefusal(explain(response), response.status);
  }
  try {
    return await readBoundedJson<T>(response, MAX_ANSWER_BYTES);
  } catch {
    throw new ConnectorRefusal(NOT_JIRA, 502);
  }
}
