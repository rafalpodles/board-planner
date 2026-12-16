import { NextResponse } from "next/server";

export type ConfigResult<T> = { ok: true; data: T } | { ok: false; error: string; status: number };

export function refused(error: string, status: number): { ok: false; error: string; status: number } {
  return { ok: false, error, status };
}

export function respond<T>(result: ConfigResult<T>, status = 200): NextResponse {
  return result.ok
    ? NextResponse.json(result.data, { status })
    : NextResponse.json({ error: result.error }, { status: result.status });
}
