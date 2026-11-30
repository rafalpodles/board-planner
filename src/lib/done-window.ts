export const DONE_WINDOW_DAYS = [0, 7, 14, 30, 90] as const;
export type DoneWindowDays = (typeof DONE_WINDOW_DAYS)[number];
export const DEFAULT_DONE_WINDOW_DAYS: DoneWindowDays = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface DoneWindowNotice {
  days: number;
  hidden: number;
  showingAll: boolean;
}

export function isDoneWindowDays(value: unknown): value is DoneWindowDays {
  return (DONE_WINDOW_DAYS as readonly unknown[]).includes(value);
}

export function doneWindowDaysOf(project: { doneWindowDays?: unknown } | null | undefined): DoneWindowDays {
  const days = project?.doneWindowDays;
  return isDoneWindowDays(days) ? days : DEFAULT_DONE_WINDOW_DAYS;
}

export function doneWindowCutoff(days: number, now = Date.now()): Date {
  return new Date(now - days * DAY_MS);
}

export function doneWindowLabel(days: number): string {
  return days === 0 ? "All" : `Last ${days} days`;
}
