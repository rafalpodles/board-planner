import { NextResponse } from "next/server";
import { withProjectPermission } from "@/lib/middleware";
import { interruptTurn } from "@/lib/pm/turn-lock";

export const POST = withProjectPermission("pm.chat", async (_request, { params, user }) => {
  const { projectId } = await params;

  // Conversations are private, so stopping one is too — an admin may still override
  const outcome = interruptTurn(projectId, String(user._id), user.role === "admin");

  if (outcome === "not-running") {
    return NextResponse.json(
      { error: "No PM turn is running for this project" },
      { status: 404 }
    );
  }
  if (outcome === "forbidden") {
    return NextResponse.json(
      { error: "That PM turn belongs to another user" },
      { status: 403 }
    );
  }

  return NextResponse.json({ interrupted: true });
});
