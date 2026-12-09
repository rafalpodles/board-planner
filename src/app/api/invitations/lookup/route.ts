import { refusedHost } from "@/lib/middleware";
import { NextResponse } from "next/server";
import { scopedForRequest } from "@/lib/db-scope";
import { readJsonBody } from "@/lib/request-body";
import { getClientIp } from "@/lib/auth";
import { isRateLimited, recordFailedAttempt, sourceKey } from "@/lib/rate-limit";
import { provenanceRefusal } from "@/lib/session";
import { findInvitationByToken } from "@/lib/invitations";
import { INVITATION_REFUSALS } from "@/lib/invitation-refusals";
import { toApiInvitations } from "@/lib/invitation-view";
import { getOrganisation } from "@/lib/organisation";
import { organisationDomain, originFor } from "@/lib/organisation-host";

const LOOKUPS_PER_SOURCE = 60;

const namedOrNull = (name: string | undefined) => (name && name !== "default" ? name : null);

export async function POST(request: Request) {
  const db = await scopedForRequest(request);
  if (!db) return refusedHost(request);
  const refusal = provenanceRefusal(request);
  if (refusal) return refusal;

  const clientIp = getClientIp(request);
  // The link is the secret, and a bucket shared by every caller with no address would only let
  // anybody stop every invitation being used (BP-840)
  const throttleKey = clientIp ? sourceKey(clientIp, "invitation-lookup") : null;
  if (throttleKey) {
    if (await isRateLimited(throttleKey, LOOKUPS_PER_SOURCE)) {
      return NextResponse.json({ error: "Too many attempts. Try again in 15 minutes." }, { status: 429 });
    }
    await recordFailedAttempt(throttleKey);
  }

  const read = await readJsonBody<{ token?: unknown }>(request);
  if (!read.ok) return read.response;
  if (typeof read.value.token !== "string" || !read.value.token) {
    return NextResponse.json({ error: INVITATION_REFUSALS.unknown }, { status: 400 });
  }

  const found = await findInvitationByToken(db, read.value.token);
  if (!found.ok) {
    return NextResponse.json(
      { error: INVITATION_REFUSALS[found.reason], reason: found.reason },
      { status: 400 }
    );
  }
  // Refused without being withdrawn: an address held without confirmation proves nothing, and the
  // invitation is valid again once it is released
  if (await db.User.exists({ email: found.invitation.email })) {
    return NextResponse.json(
      { error: INVITATION_REFUSALS.used, reason: "used" },
      { status: 400 }
    );
  }
  const [view] = await toApiInvitations(db, [found.invitation]);
  // Said only in the cloud, where an invitation is to somebody's organisation and not to the product itself
  const cloud = organisationDomain() !== null;
  const origin = cloud ? await originFor(db) : null;
  return NextResponse.json({
    organisation: cloud ? namedOrNull((await getOrganisation(db.organisation)).name) : null,
    address: origin ? new URL(origin).host : null,
    email: view.email,
    role: view.role,
    boards: view.boards.map(({ name, relation, roleName }) => ({ name, relation, roleName })),
    invitedBy: view.invitedBy ? view.invitedBy.fullName || view.invitedBy.username : null,
    expiresAt: view.expiresAt,
  });
}
