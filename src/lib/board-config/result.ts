export type ConfigResult<T> = { ok: true; data: T } | { ok: false; error: string; status: number };

export function refused(error: string, status: number): { ok: false; error: string; status: number } {
  return { ok: false, error, status };
}
