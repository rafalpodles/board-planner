// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useShownBriefly } from "./use-shown-briefly";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("useShownBriefly", () => {
  it("shows the label, and takes it down by itself", () => {
    const { result } = renderHook(() => useShownBriefly());
    expect(result.current.shown).toBe(false);

    act(() => result.current.show());
    act(() => vi.advanceTimersByTime(1999));
    expect(result.current.shown).toBe(true);

    act(() => vi.advanceTimersByTime(1));
    expect(result.current.shown).toBe(false);
  });

  it("starts the time over when shown again", () => {
    const { result } = renderHook(() => useShownBriefly());
    act(() => result.current.show());
    act(() => vi.advanceTimersByTime(1500));

    act(() => result.current.show());
    act(() => vi.advanceTimersByTime(1500));

    expect(result.current.shown).toBe(true);
  });

  it("can be taken down early", () => {
    const { result } = renderHook(() => useShownBriefly());
    act(() => result.current.show());

    act(() => result.current.hide());

    expect(result.current.shown).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves nothing running once it is gone from the page", () => {
    const { result, unmount } = renderHook(() => useShownBriefly());
    act(() => result.current.show());
    expect(vi.getTimerCount()).toBe(1);

    unmount();

    expect(vi.getTimerCount()).toBe(0);
  });
});
