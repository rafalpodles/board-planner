import { NextResponse } from "next/server";
import { connectDB } from "@/lib/db";
import { readJsonBody } from "@/lib/request-body";
import { withProjectPermission } from "@/lib/middleware";
import { isValidEmail, normaliseEmail } from "@/lib/email";
import { isRateLimited, recordFailedAttempt } from "@/lib/rate-limit";
import { originFor } from "@/lib/organisation-host";
import { inviteToBoard, recordDelivery } from "@/lib/invitations";
import { memberLimitRefusal } from "@/lib/member-limit";
import { deliverTo, INTERACTIVE_ONLY, NO_ORIGIN_ERROR } from "@/lib/invitation-mail";
import { deliverWithinBudget, invitationRefusal } from "@/lib/invitation-throttle";
import { logInstanceAudit } from "@/lib/instanceAudit";
import { logProjectAudit } from "@/lib/projectAudit";
import { resolveRoleInput, relationLabel } from "@/lib/roles";
import { refuseRoleChange } from "@/lib/role-grant";
import type { ApiBoardInvitation } from "@/types";

// Each one may send mail to an address the sender chooses, so an owner gets a budget, not a hose; the
// organisation and the address get ceilings of their own (invitation-throttle.ts)
const INVITES_PER_OWNER = 30;

export const GET = withProjectPermission("member.manage", async (_request, { params, user, db }) => {
  if (user.viaMachineCredential) {
    return NextResponse.json({ error: INTERACTIVE_ONLY }, { status: 403 });
  }
  const { projectId } = await params;
  await connectDB();
  const pending = await db.Invitation.find({ status: "pending", "boards.project": projectId })
    .sort({ createdAt: -1 })
    .lean();
  const [held, adders] = await Promise.all([
    db.User.find({ email: { $in: pending.map((i) => i.email) } }).select("email").lean(),
    db.User.find({
      _id: { $in: pending.flatMap((i) => i.boards.map((b) => b.addedBy)) },
    })
      .select("username")
      .lean(),
  ]);
  const taken = new Set(held.map((u) => u.email));
  const usernameOf = new Map(adders.map((u) => [String(u._id), u.username]));
  const now = Date.now();

  const rows: ApiBoardInvitation[] = pending
    .filter((i) => !taken.has(i.email))
    .flatMap((i) => {
      const entry = i.boards.find((b) => String(b.project) === String(projectId));
      if (!entry) return [];
      return [
        {
          _id: String(i._id),
          email: i.email,
          relation: entry.relation,
          addedBy: usernameOf.get(String(entry.addedBy)) ?? null,
          expiresAt: new Date(i.expiresAt).toISOString(),
          expired: new Date(i.expiresAt).getTime() <= now,
        },
      ];
    });
  return NextResponse.json(rows);
});

export const POST = withProjectPermission("member.manage", async (request, { params, user, db }) => {
  if (user.viaMachineCredential) {
    return NextResponse.json({ error: INTERACTIVE_ONLY }, { status: 403 });
  }
  const { projectId } = await params;

  const ownerKey = `board-invite:${String(user._id)}`;
  if (await isRateLimited(ownerKey, INVITES_PER_OWNER)) {
    return NextResponse.json({ error: "Too many invitations. Try again in 15 minutes." }, { status: 429 });
  }

  const read = await readJsonBody<{ email?: unknown; relation?: unknown }>(request);
  if (!read.ok) return read.response;
  const { email: rawEmail, relation: rawRelation = "member" } = read.value;
  if (typeof rawEmail !== "string" || !rawEmail.trim()) {
    return NextResponse.json({ error: "Enter the address to invite" }, { status: 400 });
  }
  const email = normaliseEmail(rawEmail);
  if (!isValidEmail(email)) {
    return NextResponse.json({ error: "That does not look like an email address" }, { status: 400 });
  }
  await connectDB();
  const resolved = await resolveRoleInput(db, rawRelation);
  if (!resolved.ok) return NextResponse.json({ error: resolved.error }, { status: 400 });
  const relation = resolved.relation;
  const pending = await db.Invitation.findOne({ email, status: "pending", expiresAt: { $gt: new Date() }, "boards.project": projectId })
    .select("boards")
    .lean();
  const before = pending?.boards.find((b) => String(b.project) === String(projectId))?.relation;
  const roleRefusal = await refuseRoleChange(db, user, projectId, before, relation);
  if (roleRefusal) return roleRefusal;
  const named = (await relationLabel(db, relation)).toLowerCase();

  const origin = await originFor(db);
  if (!origin) return NextResponse.json({ error: NO_ORIGIN_ERROR }, { status: 500 });

  const project = await db.Project.findById(projectId).select("key name").lean();
  if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });

  // Spent before the account check, so the answer to "does this address have an account" is
  // budgeted like everything else this route answers
  await recordFailedAttempt(ownerKey);
  if (await db.User.exists({ email })) {
    return NextResponse.json(
      { error: "That address already has an account. Add them by username above." },
      { status: 409 }
    );
  }

  const refused = await invitationRefusal(db, email);
  if (refused) return refused;

  // An address that is already a pending invitation joins that seat; only a new one needs room
  const full = await memberLimitRefusal(db, { email });
  if (full) return full;

  const outcome = await inviteToBoard(db, {
    email,
    project: projectId,
    relation,
    judged: before ?? null,
    invitedBy: user._id,
  });
  if (outcome.kind === "changed") {
    return NextResponse.json({ error: "That invitation changed while you were saving. Reload the page and try again." }, { status: 409 });
  }

  if (outcome.kind === "held") {
    const inviter = await db.User.findById(outcome.invitedBy).select("username deactivatedAt").lean();
    // Nobody joins through a lapsed invitation, so waiting for them to join would be waiting for ever.
    // Only an administrator resends; its sender, while active, can withdraw their own board
    const from = inviter ? ` from ${inviter.username}` : "";
    const withdrawer = inviter && !inviter.deactivatedAt ? `, or ${inviter.username} to withdraw it` : "";
    const error = outcome.expired
      ? `${email}'s invitation${from} has expired. Ask an administrator to send it again or revoke it${withdrawer}, then invite them here.`
      : `${email} already has an invitation${from} that this board cannot join. Add them by username once they have joined.`;
    return NextResponse.json({ error }, { status: 409 });
  }

  if (outcome.kind !== "created") {
    void logProjectAudit(
      db,
      projectId,
      String(user._id),
      "member_invited",
      outcome.kind === "added"
        ? `${email}: added to the pending invitation as ${named}`
        : `${email}: invitation to this board now as ${named}`
    );
    return NextResponse.json({ outcome: outcome.kind });
  }

  const delivery = await deliverWithinBudget(db, email, origin, outcome.token, () =>
    deliverTo(
      db.organisation,
      email,
      outcome.token,
      origin,
      user,
      "member",
      [{ project: projectId, relation }],
      [project],
      new Map([[relation, named]])
    )
  );
  await recordDelivery(db, outcome.invitation._id, outcome.token, delivery.delivery);

  void logProjectAudit(db, projectId, String(user._id), "member_invited", `${email}: invited as ${named}`);
  void logInstanceAudit(db, {
    action: "invitation_sent",
    user: user._id,
    actorUsername: user.username,
    target: email,
    detail: `as a member, ${project.key} (${named}), ${delivery.delivery === "email" ? "by email" : "as a link"}`,
  });
  return NextResponse.json({ outcome: "created", ...delivery }, { status: 201 });
});
