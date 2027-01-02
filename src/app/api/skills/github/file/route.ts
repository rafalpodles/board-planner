import { NextResponse } from "next/server";
import { machineRefusal } from "@/lib/machine-refusal";
import { withAdmin } from "@/lib/middleware";
import { isCommit, isRepositoryPath } from "@/lib/skill-address";
import { readPlace, readSourceFile, sourceFailure } from "@/lib/skill-repository";

/** One file of a skill that was found, to read before it is added */
export const GET = withAdmin(async (request, { user }) => {
  const refused = machineRefusal(user);
  if (refused) return refused;
  const asked = Object.fromEntries(new URL(request.url).searchParams);
  if (!isRepositoryPath(asked.path) || !isCommit(asked.sha)) return NextResponse.json({ error: "No such file" }, { status: 400 });
  try {
    const { repository, place } = readPlace({ address: asked.address, commit: asked.commit, folder: "" });
    return NextResponse.json({ text: await readSourceFile(repository, place.commit, asked.path, asked.sha) });
  } catch (error) {
    const failure = sourceFailure(error);
    if (!failure) throw error;
    return NextResponse.json({ error: failure.error }, { status: failure.status });
  }
});
