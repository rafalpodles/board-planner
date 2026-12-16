import { NextResponse } from "next/server";
import type { IUser } from "@/types";

// A token sitting on a worker's disk is readable by the agent running there
export function machineRefusal(user: Pick<IUser, "viaMachineCredential">, error = "Interactive session required"): NextResponse | null {
  return user.viaMachineCredential ? NextResponse.json({ error }, { status: 403 }) : null;
}
