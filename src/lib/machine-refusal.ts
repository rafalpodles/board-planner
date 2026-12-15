import { NextResponse } from "next/server";
import type { IUser } from "@/types";

// A token sitting on a worker's disk is readable by the agent running there
export function machineRefusal(user: Pick<IUser, "viaMachineCredential">): NextResponse | null {
  return user.viaMachineCredential
    ? NextResponse.json({ error: "Interactive session required" }, { status: 403 })
    : null;
}
