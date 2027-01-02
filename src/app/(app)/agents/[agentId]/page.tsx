"use client";

import { holds } from "@/lib/permissions";
import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import {
  DndContext,
  DragOverlay,
  KeyboardCode,
  KeyboardCoordinateGetter,
  KeyboardSensor,
  PointerSensor,
  closestCorners,
  getFirstCollision,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { useAuth } from "@/hooks/use-auth";
import { useProjects } from "@/hooks/use-projects";
import { useLeaveGuard } from "@/hooks/use-leave-guard";
import { useShownBriefly } from "@/hooks/use-shown-briefly";
import { PageContent } from "@/components/shell/PageContent";
import { PageHeader } from "@/components/shell/PageHeader";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { agentProblems } from "@/lib/agent-rules";
import type { AgentComposition, ApiSkillSummary } from "@/types";
import { BUCKETS } from "../catalog";
import { useStore } from "../store";
import { useSkills } from "../skills-store";
import { sameComposition, sameSkills, useChosenSkills, useComposition } from "../useComposition";
import { BlockBody, Bucket, Palette, SKILL_PREFIX, SkillBody, SkillBucket } from "../components/blocks";
import { AUTO_SCROLL, accepting, collisionDetection } from "../drag";

const ARROWS: string[] = [
  KeyboardCode.Down,
  KeyboardCode.Up,
  KeyboardCode.Left,
  KeyboardCode.Right,
];

/**
 * Where an arrow key moves the drag.
 *
 * `sortableKeyboardCoordinates` computes the next position from the items of a `SortableContext`.
 * A bucket entry is a `useSortable` and lives in one; a palette block is a plain `useDraggable`
 * and belongs to none, so the getter had nothing to compute from and returned nothing — dnd-kit
 * announced "Picked up draggable item new:implement" and then every arrow key did nothing at all,
 * for ever (BP-455). Composing an agent was the one thing that screen could not be made to do
 * without a mouse.
 *
 * A sortable active is handed straight back to the sortable getter, so every gesture that worked
 * before this change still runs the code that made it work. Everything else searches the droppable
 * rectangles in the direction pressed, which is what dnd-kit does for its own multiple-container
 * example.
 *
 * **Deleting the delegation changes no assertion in the spec beside this file, and that is
 * measured rather than assumed.** Four shapes were tried: two entries; three entries with the
 * first travelling to the end; three entries whose rows are deliberately unequal in height (58,
 * 42, 58 px, since `sortableKeyboardCoordinates` differs from the search below only by an offset
 * of `collisionRect.height - newRect.height`); and an entry moved from one bucket to another. The
 * search answers identically in all four.
 *
 * It is kept anyway, and the reason is minimum change rather than evidence: the palette path is
 * what was broken, and replacing the library's getter for a case it was written for buys nothing.
 * A future reader who wants this line gone should delete it knowing the suite will stay green.
 */
const keyboardCoordinates: KeyboardCoordinateGetter = (event, args) => {
  const { active, collisionRect, droppableRects, droppableContainers } = args.context;
  if (active?.data.current?.sortable) return sortableKeyboardCoordinates(event, args);
  if (!ARROWS.includes(event.code)) return;
  event.preventDefault();
  if (!active || !collisionRect) return;

  const ahead = accepting(active.id, droppableContainers.getEnabled()).filter((container) => {
    const rect = droppableRects.get(container.id);
    if (!rect) return false;
    switch (event.code) {
      case KeyboardCode.Down:
        return collisionRect.top < rect.top;
      case KeyboardCode.Up:
        return collisionRect.top > rect.top;
      case KeyboardCode.Right:
        return collisionRect.left < rect.left;
      case KeyboardCode.Left:
        return collisionRect.left > rect.left;
      default:
        return false;
    }
  });

  const id = getFirstCollision(
    closestCorners({
      active,
      collisionRect,
      droppableRects,
      droppableContainers: ahead,
      pointerCoordinates: null,
    }),
    "id"
  );
  if (id == null) return;

  const rect = droppableRects.get(id);
  return rect && { x: rect.left, y: rect.top };
};

export default function AgentDetailPage() {
  const params = useParams<{ agentId: string }>();
  const store = useStore();
  const { isAdmin } = useAuth();
  const { projects } = useProjects();
  const agent = store.allAgents.find((a) => a._id === params.agentId);

  /**
   * The same three answers `mayEdit` gives on the server (`api/agents/[agentId]/route.ts`).
   * A personal agent needs no owner check here: `/api/agents` only ever sends the reader their
   * own, so `scope: "user"` in this list always means mine.
   *
   * Without this the palette, the drag, the remove buttons and Save were all rendered to
   * everybody — a member could spend a minute rearranging Default's gates and learn only on
   * pressing Save that it was never theirs to change. The catalog one level up already withholds
   * its actions "where it would 403"; this is that, one screen down.
   */
  const mayEdit =
    agent?.scope === "user" ||
    (agent?.scope === "project"
      ? holds(projects.find((p) => p._id === agent.projectId), "agent.manage")
      : isAdmin);

  const lookup = (key: string) => [...store.allSteps, ...store.allGates].find((b) => b.key === key);
  const { entries, dragging, composition, onDragStart, onDragEnd, addTo, remove } = useComposition(
    agent?.composition,
    lookup
  );

  const { shown: saved, show: showSaved } = useShownBriefly();

  const library = useSkills(true);
  const skills = useChosenSkills(agent?.skills);
  const [draggedSkill, setDraggedSkill] = useState<ApiSkillSummary | null>(null);
  const [refusal, setRefusal] = useState("");
  // `store.renameAgent` and `PUT /api/agents/:id`'s name/description have existed since the
  // catalog was written and nothing ever called them, so a typo in an agent's name was permanent
  // short of delete-and-recreate — which the in-use guard may itself refuse.
  const [naming, setNaming] = useState<{ name: string; description: string } | null>(null);
  const problems = agentProblems(composition, lookup);

  // What this page last saved, until the catalog reports the agent again: a save can land while the
  // read after it fails, and the stale copy is then no baseline to compare against
  const [savedAs, setSavedAs] = useState<{ composition: AgentComposition; skills: string[] } | null>(null);
  useEffect(() => setSavedAs(null), [agent?.composition]);
  const stored = savedAs ?? agent;
  const unsaved = mayEdit && !!stored && !(sameComposition(composition, stored.composition) && sameSkills(skills.chosen, stored.skills));
  useLeaveGuard(unsaved, "This agent has changes that are not saved. Leave without saving them?");

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: keyboardCoordinates })
  );

  if (store.loading) return <PageHeader title="Agent" subtitle="Loading" />;

  // "No agent with that id" reads as deleted, and this screen is reached from bookmarks. A read
  // that failed knows nothing about whether the agent exists.
  if (store.failed && !agent) {
    return (
      <>
        <PageHeader title="Agent" subtitle="Could not load" />
        <LoadFailed
          testId="agent-editor-error"
          className="py-12"
          message="Failed to load the catalog, so this page cannot say whether the agent is there."
          onRetry={store.retry}
        />
      </>
    );
  }

  if (!agent) {
    return (
      <>
        <PageHeader title="Agent" subtitle="Not found" />
        <PageContent width="default">
          <p className="text-dense text-text-muted">
            No agent with that id.{" "}
            <Link href="/agents" className="text-primary">
              Back to Agents
            </Link>
            .
          </p>
        </PageContent>
      </>
    );
  }

  return (
    <>
      <PageHeader
        title={agent.name}
        subtitle={agent.description}
        actions={
          <>
            <Link href="/agents">
              <Button size="sm" variant="secondary">
                Back
              </Button>
            </Link>
            {/* Not the shipped three: `agent-seed.ts` finds them by NAME, so renaming one makes
                the next seed mint a second agent called Default beside it. The route does not
                refuse it — that gap is worth its own ticket; withholding the affordance is what
                this screen can do about it today. */}
            {mayEdit && !agent.builtIn && !naming && (
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setNaming({ name: agent.name, description: agent.description })}
              >
                Rename
              </Button>
            )}
            {mayEdit && (
              <Button
                size="sm"
                onClick={async () => {
                  setRefusal("");
                  try {
                    const content = { composition, skills: skills.chosen };
                    await store.saveAgent(agent._id, content);
                    setSavedAs(content);
                    showSaved();
                  } catch (error) {
                    setRefusal(error instanceof Error ? error.message : "Could not save");
                  }
                }}
              >
                {saved && !unsaved ? "Saved" : "Save"}
              </Button>
            )}
            {/* Mounted empty: a live region that arrives already filled is often not announced */}
            {mayEdit && (
              <span role="status" className="text-meta text-warning">
                {unsaved ? "Unsaved changes" : ""}
              </span>
            )}
          </>
        }
      />

      <PageContent width="default">
        {store.failed && (
          <LoadFailed
            testId="agent-editor-stale"
            variant="row"
            message="Failed to refresh the catalog, so what follows may be out of date."
            busy={store.refreshing}
            onRetry={store.reload}
          />
        )}

        {naming && (
          <form
            className="mb-4 flex flex-col gap-2 rounded-lg border border-border bg-bg-card p-3.5 sm:flex-row"
            onSubmit={async (e) => {
              e.preventDefault();
              setRefusal("");
              try {
                await store.renameAgent(agent._id, naming.name.trim(), naming.description.trim());
                setNaming(null);
              } catch (error) {
                setRefusal(error instanceof Error ? error.message : "Could not rename");
              }
            }}
          >
            <Input
              aria-label="Agent name"
              value={naming.name}
              onChange={(e) => setNaming({ ...naming, name: e.target.value })}
              size="sm"
              wrapperClassName="min-w-0 flex-1"
            />
            <Input
              aria-label="Agent description"
              value={naming.description}
              onChange={(e) => setNaming({ ...naming, description: e.target.value })}
              size="sm"
              wrapperClassName="min-w-0 flex-[2]"
            />
            <Button size="sm" type="submit" disabled={!naming.name.trim()}>
              Save Name
            </Button>
            <Button size="sm" type="button" variant="secondary" onClick={() => setNaming(null)}>
              Cancel
            </Button>
          </form>
        )}

        {!mayEdit && (
          <p
            data-testid="agent-read-only"
            className="mb-4 rounded-lg border border-border bg-bg-card px-3.5 py-2.5 text-dense text-text-muted"
          >
            {agent.scope === "project"
              ? "A project admin composes this project's agents. You can read it here."
              : "An admin composes the shipped agents. You can read it here."}
          </p>
        )}

        {refusal && (
          <p className="mb-4 rounded-lg border border-danger/40 bg-danger/10 px-3.5 py-2.5 text-dense text-danger">
            Not saved. {refusal}
          </p>
        )}

        {problems.length > 0 && (
          <ul className="mb-4 flex flex-col gap-1.5">
            {problems.map((problem) => (
              <li
                key={problem.message}
                className={`rounded-lg border px-3.5 py-2.5 text-dense ${
                  problem.severity === "broken"
                    ? "border-danger/40 bg-danger/10 text-danger"
                    : "border-warning/40 bg-warning/10 text-warning"
                }`}
              >
                {problem.message}
              </li>
            ))}
          </ul>
        )}

        <DndContext
          sensors={sensors}
          collisionDetection={collisionDetection}
          autoScroll={AUTO_SCROLL}
          onDragStart={(event) => {
            onDragStart(event);
            setDraggedSkill(library.skills?.find(({ _id }) => `${SKILL_PREFIX}${_id}` === event.active.id) ?? null);
          }}
          onDragCancel={() => setDraggedSkill(null)}
          onDragEnd={(event) => {
            if (!draggedSkill) return onDragEnd(event);
            setDraggedSkill(null);
            if (event.over) skills.add(draggedSkill._id);
          }}
        >
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_260px]">
            <div>
              {BUCKETS.map((bucket) => (
                <Bucket
                  key={bucket.id}
                  id={bucket.id}
                  label={bucket.label}
                  hint={bucket.hint}
                  entries={entries[bucket.id]}
                  lookup={lookup}
                  readOnly={!mayEdit}
                  onRemove={remove}
                />
              ))}
              <SkillBucket
                chosen={skills.chosen}
                library={library.skills}
                failed={library.failed}
                busy={library.refreshing}
                onRetry={library.reload}
                onRemove={mayEdit ? skills.remove : undefined}
              />
            </div>

            {mayEdit && (
              <Palette
                steps={store.allSteps}
                gates={store.allGates}
                skills={library.skills ?? []}
                chosen={skills.chosen}
                onAdd={addTo}
                onAddSkill={skills.add}
              />
            )}
          </div>

          <DragOverlay>
            {(dragging || draggedSkill) && (
              <div className="rounded-lg border border-primary bg-bg-card px-3 py-2 shadow-lg">
                {dragging ? <BlockBody block={dragging} /> : draggedSkill && <SkillBody skill={draggedSkill} />}
              </div>
            )}
          </DragOverlay>
        </DndContext>
      </PageContent>
    </>
  );
}
