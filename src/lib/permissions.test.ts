import { describe, expect, it } from "vitest";
import {
  ADMINISTRATION_PERMISSIONS,
  PERMISSIONS,
  PRESET_ROLES,
  WORK_PERMISSIONS,
  isAdministration,
  ROLE_ORDER,
  isPermission,
  permissionsOfRelation,
  relationsPermitting,
  roleOptions,
  roleWithArticle,
  userIdOf,
  creationRights,
  mayOnTask,
  mayOnlyAsAssignee,
  TAKES_ASSIGNMENTS,
} from "./permissions";
import { GRANT_RELATIONS } from "@/types";

describe("the permission catalogue", () => {
  it("names each permission once, as work or as administration and never both", () => {
    expect(new Set(PERMISSIONS).size).toBe(PERMISSIONS.length);
    const work = new Set<string>(WORK_PERMISSIONS);
    expect(ADMINISTRATION_PERMISSIONS.filter((p) => work.has(p))).toEqual([]);
    expect(PERMISSIONS.length).toBe(WORK_PERMISSIONS.length + ADMINISTRATION_PERMISSIONS.length);
  });

  it("spells every permission as area.verb, or area.verb.own or .assigned for one over the holder's own tasks", () => {
    expect(PERMISSIONS.filter((p) => !/^[a-z]+\.[a-z]+(\.own|\.assigned)?$/.test(p))).toEqual([]);
  });

  it("tells administration from work", () => {
    expect(ADMINISTRATION_PERMISSIONS.every(isAdministration)).toBe(true);
    expect(WORK_PERMISSIONS.some(isAdministration)).toBe(false);
    expect(isAdministration("admin")).toBe(false);
  });

  it("recognises only what the catalogue holds", () => {
    expect(PERMISSIONS.every(isPermission)).toBe(true);
    expect(isPermission("admin")).toBe(false);
    expect(isPermission("access")).toBe(false);
    expect(isPermission(undefined)).toBe(false);
  });
});

describe("the preset roles", () => {
  it("gives an owner every permission", () => {
    expect([...PRESET_ROLES.owner].sort()).toEqual([...PERMISSIONS].sort());
  });

  it("gives a member the work and none of the administration, and nothing scoped to its own tasks", () => {
    const own = ["task.edit.own", "task.edit.assigned", "task.delete.own"];
    expect([...PRESET_ROLES.member].sort()).toEqual(WORK_PERMISSIONS.filter((p) => !own.includes(p)).sort());
  });

  it("holds the own-task permissions in no built-in role but the owner's", () => {
    for (const own of ["task.edit.own", "task.edit.assigned", "task.delete.own"] as const) {
      expect(PRESET_ROLES.owner.has(own)).toBe(true);
      expect(PRESET_ROLES.member.has(own) || PRESET_ROLES.commenter.has(own) || PRESET_ROLES.viewer.has(own)).toBe(false);
    }
  });

  it("gives nobody without a grant anything, nor a stored relation it does not know", () => {
    expect(permissionsOfRelation(null).size).toBe(0);
    expect(permissionsOfRelation("guest" as never).size).toBe(0);
    expect(permissionsOfRelation("constructor" as never).size).toBe(0);
    expect(permissionsOfRelation("member")).toBe(PRESET_ROLES.member);
  });
});

describe("viewer and commenter (BP-1180)", () => {
  it("lets a viewer read the board and nothing else", () => {
    expect([...PRESET_ROLES.viewer]).toEqual(["project.read"]);
  });

  it("lets a commenter read, comment and watch, and nothing else", () => {
    expect([...PRESET_ROLES.commenter].sort()).toEqual(["project.read", "task.comment", "task.watch"]);
  });

  it("gives neither a single administration permission", () => {
    expect([...PRESET_ROLES.viewer, ...PRESET_ROLES.commenter].filter(isAdministration)).toEqual([]);
  });

  it("names which roles hold a permission", () => {
    expect(relationsPermitting("project.read")).toEqual(["owner", "member", "commenter", "viewer"]);
    expect(relationsPermitting("task.comment")).toEqual(["owner", "member", "commenter"]);
    expect(relationsPermitting("task.edit")).toEqual(["owner", "member"]);
    expect(relationsPermitting("member.manage")).toEqual(["owner"]);
  });

  it("offers every stored relation exactly once, most power first", () => {
    expect([...ROLE_ORDER].sort()).toEqual([...GRANT_RELATIONS].sort());
    expect(roleOptions().map((o) => o.value)).toEqual(["owner", "member", "commenter", "viewer"]);
    expect(roleOptions(true).every((o) => o.label.includes(": "))).toBe(true);
  });

  it("puts the right article before a role", () => {
    expect(GRANT_RELATIONS.map((role) => roleWithArticle(role))).toEqual(["an owner", "a member", "a commenter", "a viewer"]);
  });
});

describe("what one person may do to one task (BP-1184)", () => {
  const own = { own: true, assigned: false, inBacklog: true };
  const othersInBacklog = { own: false, assigned: false, inBacklog: true };
  const ownTakenOn = { own: true, assigned: false, inBacklog: false };

  it("lets a board-wide permission act on any task, own or not, in any column", () => {
    const actions = ["edit", "move", "archive", "delete"] as const;
    for (const action of actions) {
      const held = [{ edit: "task.edit", move: "task.move", archive: "task.archive", delete: "task.delete" }[action]];
      for (const task of [own, othersInBacklog, ownTakenOn, { own: false, assigned: false, inBacklog: false }]) {
        expect(mayOnTask(held, action, task), `${action} ${JSON.stringify(task)}`).toBe(true);
      }
    }
  });

  it("lets Edit their own tasks edit, move and archive only the tasks the person created", () => {
    for (const action of ["edit", "move", "archive"] as const) {
      expect(mayOnTask(["task.edit.own"], action, own), action).toBe(true);
      expect(mayOnTask(["task.edit.own"], action, ownTakenOn), action).toBe(true);
      expect(mayOnTask(["task.edit.own"], action, othersInBacklog), action).toBe(false);
    }
    expect(mayOnTask(["task.edit.own"], "delete", own)).toBe(false);
  });

  it("lets Delete their own tasks delete only an own task still in a backlog column", () => {
    expect(mayOnTask(["task.delete.own"], "delete", own)).toBe(true);
    expect(mayOnTask(["task.delete.own"], "delete", ownTakenOn)).toBe(false);
    expect(mayOnTask(["task.delete.own"], "delete", othersInBacklog)).toBe(false);
    expect(mayOnTask(["task.delete.own"], "edit", own)).toBe(false);
  });

  it("reads a Set as well as a list", () => {
    expect(mayOnTask(new Set(["task.delete.own"]), "delete", own)).toBe(true);
    expect(mayOnTask(new Set<string>(), "edit", own)).toBe(false);
  });

  it("reads who created a task from an id, a populated user or nothing", () => {
    expect(userIdOf("u1")).toBe("u1");
    expect(userIdOf({ _id: "u1", username: "ann" })).toBe("u1");
    expect(userIdOf(null)).toBeNull();
    expect(userIdOf(undefined)).toBeNull();
  });

  it("lets only Move tasks or Edit their own tasks choose a new task's column, and Edit tasks or Edit their own tasks its assignee", () => {
    expect(creationRights(["task.create"])).toEqual({ place: false, assign: false });
    expect(creationRights(["task.create", "task.move"])).toEqual({ place: true, assign: false });
    expect(creationRights(["task.create", "task.edit"])).toEqual({ place: false, assign: true });
    expect(creationRights(["task.create", "task.edit.own"])).toEqual({ place: true, assign: true });
  });
});

describe("what one person may do to a task in their hands (BP-1185)", () => {
  const mine = { own: false, assigned: true, inBacklog: true };
  const theirs = { own: false, assigned: false, inBacklog: true };
  const handedToMeAndMine = { own: true, assigned: true, inBacklog: true };

  it("lets Edit tasks assigned to them edit, move and archive only a task assigned to the person, never delete it", () => {
    for (const action of ["edit", "move", "archive"] as const) {
      expect(mayOnTask(["task.edit.assigned"], action, mine), action).toBe(true);
      expect(mayOnTask(["task.edit.assigned"], action, { ...mine, inBacklog: false }), action).toBe(true);
      expect(mayOnTask(["task.edit.assigned"], action, theirs), action).toBe(false);
    }
    expect(mayOnTask(["task.edit.assigned"], "delete", mine)).toBe(false);
    expect(mayOnTask(["task.edit.own"], "edit", mine)).toBe(false);
  });

  it("says when being the assignee is the only reason a change is allowed", () => {
    expect(mayOnlyAsAssignee(["task.edit.assigned"], "edit", mine)).toBe(true);
    expect(mayOnlyAsAssignee(["task.edit.assigned"], "edit", theirs)).toBe(false);
    expect(mayOnlyAsAssignee(["task.edit.assigned", "task.edit"], "edit", mine)).toBe(false);
    expect(mayOnlyAsAssignee(["task.edit.assigned", "task.move"], "move", mine)).toBe(false);
    expect(mayOnlyAsAssignee(["task.edit.assigned", "task.move"], "edit", mine)).toBe(true);
    expect(mayOnlyAsAssignee(["task.edit.assigned", "task.edit.own"], "edit", handedToMeAndMine)).toBe(false);
    expect(mayOnlyAsAssignee(["task.edit.assigned", "task.edit.own"], "edit", mine)).toBe(true);
  });

  it("lets somebody holding Edit tasks or Edit tasks assigned to them be handed a task", () => {
    expect([...TAKES_ASSIGNMENTS].sort()).toEqual(["task.edit", "task.edit.assigned"]);
  });

  it("gives the owner Edit tasks assigned to them and leaves it off a member, who edits every task anyway", () => {
    expect(PRESET_ROLES.owner.has("task.edit.assigned")).toBe(true);
    expect(PRESET_ROLES.member.has("task.edit.assigned")).toBe(false);
    expect(PRESET_ROLES.member.has("task.edit")).toBe(true);
  });
});
