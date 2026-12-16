import { NextResponse } from "next/server";
import type { ConfigResult } from "./result";

export function respond<T>(result: ConfigResult<T>, status = 200): NextResponse {
  return result.ok
    ? NextResponse.json(result.data, { status })
    : NextResponse.json({ error: result.error }, { status: result.status });
}
