import { describe, it, expect } from "vitest";
import { Types } from "mongoose";
import { importedRow, personRefs, type MappedPerson, type RowContext } from "./rows";

const id = () => new Types.ObjectId();

function world() {
  const sourceProject = id();
  const project = id();
  const task = id();
  const otherTask = id();
  const foreignTask = id();
  const sprint = id();
  const file = id();
  const member = id();
  const leaver = id();
  const memberHere = id();
  const placeholder = id();
  const customRole = id();
  const people = new Map<string, MappedPerson>([
    [member.toHexString(), { id: memberHere, active: true }],
    [leaver.toHexString(), { id: placeholder, active: false }],
  ]);
  const ids = new Map<string, Types.ObjectId>([[sourceProject.toHexString(), project]]);
  const rowIds = new Set([sourceProject, task, otherTask, sprint, file].map((x) => x.toHexString()));
  const ctx: RowContext = {
    project,
    key: "NEW",
    name: "New name",
    rowIds,
    taskIds: new Set([task, otherTask].map((x) => x.toHexString())),
    sprintIds: new Set([sprint.toHexString()]),
    keysTaken: new Set(["TAKEN"]),
    newId: (hex) => {
      let next = ids.get(hex);
      if (!next) ids.set(hex, (next = id()));
      return next;
    },
    person: (hex) => {
      const mapped = people.get(hex);
      if (!mapped) throw new Error(`unknown ${hex}`);
      return mapped;
    },
    relation: (stored) => (stored === customRole.toHexString() ? "commenter" : stored),
  };
  const files = new Set([file.toHexString()]);
  return { ctx, files, ids, sourceProject, project, task, otherTask, foreignTask, sprint, file, member, leaver, memberHere, placeholder, customRole };
}

describe("importedRow", () => {
  it("gives a task new ids, keeps its number and dates, and drops the run state another instance held", () => {
    const w = world();
    const createdAt = new Date("2026-01-02T03:04:05Z");
    const notThisBoards = id().toHexString();
    const row = importedRow(
      "Task",
      {
        _id: w.task,
        organisation: id(),
        __v: 3,
        project: w.sourceProject,
        taskNumber: 42,
        title: "Ship it",
        description: `See ![shot](/api/uploads/${w.file.toHexString()}) and [elsewhere](/api/uploads/${notThisBoards})`,
        sprint: w.sprint,
        assignee: w.member,
        assignedBy: w.leaver,
        watchers: [w.member, w.leaver, w.member],
        createdBy: w.leaver,
        agent: id(),
        execution: { runId: "r1", workerId: "w1" },
        decision: { gate: "protected-paths", state: "pending" },
        triage: { state: "queued" },
        blockedBy: [w.otherTask, w.foreignTask],
        relations: [{ task: w.otherTask, type: "relates" }, { task: w.foreignTask, type: "parent_of" }],
        recurringParentId: w.foreignTask,
        createdAt,
        updatedAt: createdAt,
      },
      w.ctx,
      w.files
    )!;

    expect(row.organisation).toBeUndefined();
    expect(row.__v).toBeUndefined();
    expect(row._id).toEqual(w.ids.get(w.task.toHexString()));
    expect(row._id).not.toEqual(w.task);
    expect(row.project).toEqual(w.project);
    expect(row.taskNumber).toBe(42);
    expect(row.createdAt).toEqual(createdAt);
    expect(row.sprint).toEqual(w.ids.get(w.sprint.toHexString()));
    expect(row.description).toBe(`See ![shot](/api/uploads/${w.ids.get(w.file.toHexString())!.toHexString()}) and [elsewhere](/api/uploads/${notThisBoards})`);
    expect(row.assignee).toEqual(w.memberHere);
    expect(row.assignedBy).toEqual(w.placeholder);
    expect(row.watchers).toEqual([w.memberHere]);
    expect(row.createdBy).toEqual(w.placeholder);
    expect(row.agent).toBeNull();
    expect(row.decision).toBeNull();
    expect(row).not.toHaveProperty("execution");
    expect(row).not.toHaveProperty("triage");
    expect(row.blockedBy).toEqual([w.ids.get(w.otherTask.toHexString())]);
    expect(row.relations).toEqual([{ task: w.ids.get(w.otherTask.toHexString()), type: "relates" }]);
    expect(row.recurringParentId).toBeNull();
  });

  it("leaves a task assigned to somebody with no account here unassigned, and names nobody for them", () => {
    const w = world();
    const row = importedRow("Task", { _id: w.task, project: w.sourceProject, assignee: w.leaver, assignedBy: w.member, pmAssignedFor: w.member, createdBy: w.member }, w.ctx, w.files)!;
    expect(row.assignee).toBeNull();
    expect(row.assignedBy).toBeNull();
    expect(row.pmAssignedFor).toBeNull();
  });

  it("keeps a comment by somebody with no account here under their placeholder, reactions too", () => {
    const w = world();
    const row = importedRow("Comment", { _id: id(), task: w.task, author: w.leaver, body: "hi", reactions: [{ emoji: "+1", user: w.member }] }, w.ctx, w.files)!;
    expect(row.author).toEqual(w.placeholder);
    expect(row.task).toEqual(w.ids.get(w.task.toHexString()));
    expect(row.reactions).toEqual([{ emoji: "+1", user: w.memberHere }]);
  });

  it("rewrites an id a history entry carries as text", () => {
    const w = world();
    const row = importedRow("ActivityLog", { _id: id(), task: w.task, user: w.member, field: "sprint", oldValue: "", newValue: w.sprint.toHexString() }, w.ctx, w.files)!;
    expect(row.project).toEqual(w.project);
    expect(row.newValue).toBe(w.ids.get(w.sprint.toHexString())!.toHexString());
    expect(row.user).toEqual(w.memberHere);
  });

  it("gives a grant only to somebody who can hold one, through a role this organisation has", () => {
    const w = world();
    expect(importedRow("Grant", { _id: id(), subject: w.leaver, relation: "member", objectType: "project", object: w.sourceProject }, w.ctx, w.files)).toBeNull();
    const kept = importedRow("Grant", { _id: id(), subject: w.member, relation: w.customRole.toHexString(), objectType: "project", object: w.sourceProject, createdBy: w.leaver }, w.ctx, w.files)!;
    expect(kept).toMatchObject({ subject: w.memberHere, relation: "commenter", object: w.project, createdBy: w.placeholder });
  });

  it("starts the board with nothing that reaches outside it, under the key chosen", () => {
    const w = world();
    const row = importedRow(
      "Project",
      {
        _id: w.sourceProject,
        key: "OLD",
        name: "Old name",
        formerKeys: ["TAKEN", "OLDER", "NEW"],
        createdBy: w.member,
        webhooks: [{ url: "https://hooks.example/x" }],
        notificationChannels: [{ type: "slack", name: "team", webhookUrl: "enc:v3:x" }],
        pm: { enabled: true, contextNotes: `![a](/api/uploads/${w.file.toHexString()})`, mcpServers: [{ name: "notion" }], autonomy: { dailyReview: true, handleNeedsHumanReview: true, reviewHour: 9, lastReviewSlot: "2026-01-01T09" } },
        worker: { enabled: true, agent: id(), claimAssignee: w.leaver, policy: { baseBranch: "trunk" } },
        githubConnection: { login: "someone", lastSyncAt: new Date() },
        savedViews: [
          { name: "mine", owner: w.leaver, shared: false },
          { name: "team", owner: w.leaver, shared: true },
          { name: "theirs", owner: w.member, shared: false },
        ],
        groupRoleMap: [{ group: "qa", role: w.customRole.toHexString() }],
        taskCounter: 57,
      },
      w.ctx,
      w.files
    )!;
    expect(row).toMatchObject({ _id: w.project, key: "NEW", name: "New name", formerKeys: ["OLDER"], createdBy: w.memberHere, webhooks: [], notificationChannels: [], taskCounter: 57 });
    expect(row.pm).toMatchObject({ enabled: true, mcpServers: [], autonomy: { dailyReview: false, handleNeedsHumanReview: false, reviewHour: 9, lastReviewSlot: "" } });
    expect((row.pm as { contextNotes: string }).contextNotes).toContain(w.ids.get(w.file.toHexString())!.toHexString());
    expect(row.worker).toMatchObject({ enabled: false, agent: null, claimAssignee: null, policy: { baseBranch: "trunk" } });
    expect(row.githubConnection).toEqual({});
    expect((row.savedViews as { name: string }[]).map((view) => view.name)).toEqual(["team", "theirs"]);
    expect(row.groupRoleMap).toEqual([{ group: "qa", role: "commenter" }]);
  });

  it("moves a file under the new board, and its chunks under the new file", () => {
    const w = world();
    const file = importedRow("uploads.files", { _id: w.file, length: 10, metadata: { project: w.sourceProject.toHexString(), uploadedBy: w.leaver.toHexString(), organisation: id() } }, w.ctx, w.files)!;
    expect(file._id).toEqual(w.ids.get(w.file.toHexString()));
    expect(file.metadata).toMatchObject({ project: w.project, uploadedBy: w.placeholder.toHexString() });
    const chunk = importedRow("uploads.chunks", { _id: id(), files_id: w.file, n: 0 }, w.ctx, w.files)!;
    expect(chunk.files_id).toEqual(w.ids.get(w.file.toHexString()));
  });

  it("writes nothing for the rows an import leaves out", () => {
    const w = world();
    for (const collection of ["Agent", "AgentRun", "PmMessage", "Role", "User"]) {
      expect(importedRow(collection, { _id: id(), project: w.sourceProject }, w.ctx, w.files)).toBeNull();
    }
  });
});

describe("personRefs", () => {
  it("finds every person a row names, where the rows name them", () => {
    const [a, b, c, d] = [id(), id(), id(), id()];
    expect(personRefs("Task", { assignee: a, createdBy: b, watchers: [c], decision: { decidedBy: d } }).sort()).toEqual([a, b, c, d].map(String).sort());
    expect(personRefs("Comment", { author: a, reactions: [{ user: b }] }).sort()).toEqual([a, b].map(String).sort());
    expect(personRefs("uploads.files", { metadata: { uploadedBy: a.toHexString() } })).toEqual([a.toHexString()]);
    expect(personRefs("Project", { createdBy: a, worker: { claimAssignee: b }, savedViews: [{ owner: c }] }).sort()).toEqual([a, b, c].map(String).sort());
    expect(personRefs("Sprint", { project: a })).toEqual([]);
  });
});
