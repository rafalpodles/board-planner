import { describe, it, expect } from "vitest";
import { bottomFade, hasMoreBelow } from "./scroll-fade";

describe("hasMoreBelow", () => {
  it("is true while content runs past the bottom edge", () => {
    expect(hasMoreBelow({ scrollHeight: 484, scrollTop: 0, clientHeight: 428 })).toBe(true);
  });

  it("is false once scrolled to the end", () => {
    expect(hasMoreBelow({ scrollHeight: 484, scrollTop: 56, clientHeight: 428 })).toBe(false);
  });

  it("is false for content that fits", () => {
    expect(hasMoreBelow({ scrollHeight: 300, scrollTop: 0, clientHeight: 428 })).toBe(false);
  });

  it("ignores the sub-pixel remainder a zoomed page leaves at the end", () => {
    expect(hasMoreBelow({ scrollHeight: 484, scrollTop: 55.4, clientHeight: 428 })).toBe(false);
    expect(hasMoreBelow({ scrollHeight: 484, scrollTop: 54.5, clientHeight: 428 })).toBe(true);
  });
});

describe("bottomFade", () => {
  it("masks the bottom edge, prefixed for WebKit, only while there is more", () => {
    expect(bottomFade(true).maskImage).toMatch(/transparent\)$/);
    expect(bottomFade(true).WebkitMaskImage).toBe(bottomFade(true).maskImage);
    expect(bottomFade(false)).toEqual({});
  });
});
