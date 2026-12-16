import { NextResponse } from "next/server";
import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { connectDB } from "@/lib/db";
import { withProjectPermission } from "@/lib/middleware";
import { respond } from "@/lib/board-config/respond";
import { decideProposal, PROPOSAL_DECISIONS, type ProposalDecision } from "@/lib/pm/proposals";

export const POST = withProjectPermission("pm.chat", async (request, { params, user, db }) => {
  const { projectId, messageId } = await params;
  await connectDB();

  if (user.viaMachineCredential) {
    return NextResponse.json(
      { error: "A change the PM agent proposes is applied by a person, in the app" },
      { status: 403 }
    );
  }
  const read = await readAuthenticatedJsonBody(request);
  if (!read.ok) return read.response;
  const decision = read.value.decision;
  if (!PROPOSAL_DECISIONS.includes(decision as ProposalDecision)) {
    return NextResponse.json({ error: `decision must be one of: ${PROPOSAL_DECISIONS.join(", ")}` }, { status: 400 });
  }
  return respond(await decideProposal(db, projectId, messageId, user, decision as ProposalDecision));
});
