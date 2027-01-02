import type { Delivery } from "./delivery.js";
import type { BaseAccess } from "./workspace.js";

export interface BaseMoved {
  branch: string;
  from: string;
  to: string;
  /** What this change and the base branch have both changed since the run began. */
  files: string[];
}

/**
 * Says in the pull request which of its files the base branch has changed since the run began. Never
 * throws: the pull request is open by now, and a run is not worth less for a note it could not write.
 */
export async function noteMovedBase(run: {
  base: BaseAccess | undefined;
  baseBranch: string;
  baseSha: string;
  changedFiles: () => Promise<string[]>;
  delivery: Pick<Delivery, "noteBaseMoved">;
  worktreePath: string;
  prUrl: string;
  failed: (message: string) => Promise<void>;
}): Promise<void> {
  if (!run.base) return;
  try {
    const { head, files } = await run.base.changedOnBase(run.baseSha);
    const ours = new Set(files.length ? await run.changedFiles() : []);
    await run.delivery.noteBaseMoved(run.worktreePath, run.prUrl, {
      branch: run.baseBranch,
      from: run.baseSha,
      to: head,
      files: files.filter((file) => ours.has(file)),
    });
  } catch (error) {
    await run.failed(`Could not say in ${run.prUrl} whether \`${run.baseBranch}\` changed the same files meanwhile: ${String(error)}`);
  }
}
