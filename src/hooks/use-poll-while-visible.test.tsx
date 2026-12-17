// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup } from "@testing-library/react";
import { usePollWhileVisible } from "./use-poll-while-visible";

function Poller({ callback, intervalMs, enabled }: { callback: () => void; intervalMs: number; enabled?: boolean }) {
  usePollWhileVisible(callback, intervalMs, enabled);
  return null;
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  vi.useFakeTimers();
  setVisibility("visible");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("usePollWhileVisible", () => {
  it("calls at once, then once each period", () => {
    const callback = vi.fn();
    render(<Poller callback={callback} intervalMs={10_000} />);
    expect(callback).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(9_999);
    expect(callback).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(callback).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(20_000);
    expect(callback).toHaveBeenCalledTimes(4);
  });

  it("calls nothing while hidden, and once at once on being shown", () => {
    const callback = vi.fn();
    render(<Poller callback={callback} intervalMs={10_000} />);
    setVisibility("hidden");
    vi.advanceTimersByTime(60_000);
    expect(callback).toHaveBeenCalledTimes(1);

    setVisibility("visible");
    expect(callback).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(10_000);
    expect(callback).toHaveBeenCalledTimes(3);
  });

  it("mounted hidden, calls once and waits to be shown", () => {
    setVisibility("hidden");
    const callback = vi.fn();
    render(<Poller callback={callback} intervalMs={10_000} />);
    vi.advanceTimersByTime(60_000);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("a new period replaces the old one, starting with a call", () => {
    const callback = vi.fn();
    const view = render(<Poller callback={callback} intervalMs={10_000} />);
    view.rerender(<Poller callback={callback} intervalMs={60_000} />);
    expect(callback).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(59_999);
    expect(callback).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(callback).toHaveBeenCalledTimes(3);
  });

  it("disabled, or unmounted, calls nothing more", () => {
    const disabled = vi.fn();
    render(<Poller callback={disabled} intervalMs={10_000} enabled={false} />);
    vi.advanceTimersByTime(60_000);
    expect(disabled).not.toHaveBeenCalled();

    const callback = vi.fn();
    const view = render(<Poller callback={callback} intervalMs={10_000} />);
    view.unmount();
    vi.advanceTimersByTime(60_000);
    setVisibility("hidden");
    setVisibility("visible");
    expect(callback).toHaveBeenCalledTimes(1);
  });
});
