// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
const DEFAULT_TICK_MS = 5 * 60 * 1000;
const SHORTEST_TICK_MS = 60 * 1000;
const LONGEST_TICK_MS = 2_147_483_647;

/** `JIRA_SYNC_TICK_MS`: five minutes unless set, `0` off; under a minute, or not a number, falls back and says so */
export function jiraSyncTickMs(raw = process.env.JIRA_SYNC_TICK_MS, warn = false): number {
  if (raw === undefined || raw.trim() === "") return DEFAULT_TICK_MS;
  const parsed = Number(raw);
  if (parsed === 0 || (parsed >= SHORTEST_TICK_MS && parsed <= LONGEST_TICK_MS)) return parsed;
  if (warn) console.warn(`JIRA_SYNC_TICK_MS=${raw} is not 0 or a number of milliseconds from ${SHORTEST_TICK_MS}; using ${DEFAULT_TICK_MS}`);
  return DEFAULT_TICK_MS;
}
