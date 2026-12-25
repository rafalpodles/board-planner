import { beforeEach, describe, expect, it } from "vitest";
import { KEPT_BOARDS, forgetBoards, recallBoard, rememberBoard, type RememberedBoard } from "./board-memory";

const board = (key: string) => ({ project: { key }, sprints: [], tasks: [], olderDone: null, scope: "all", tag: key }) as unknown as RememberedBoard;

beforeEach(forgetBoards);

describe("board memory", () => {
  it("keeps the boards seen last, dropping the one left alone longest", () => {
    for (let n = 0; n < KEPT_BOARDS; n++) rememberBoard(`v${n}`, board(`v${n}`));
    rememberBoard("v0", board("v0 again"));
    rememberBoard("one more", board("one more"));

    expect(recallBoard("v0")?.tag).toBe("v0 again");
    expect(recallBoard("v1")).toBeNull();
    expect(recallBoard("v2")).not.toBeNull();
    expect(recallBoard("one more")).not.toBeNull();
  });

  it("holds nothing once told to forget", () => {
    rememberBoard("v", board("v"));
    forgetBoards();
    expect(recallBoard("v")).toBeNull();
  });
});
