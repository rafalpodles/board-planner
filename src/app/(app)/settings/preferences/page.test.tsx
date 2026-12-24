// @vitest-environment happy-dom
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import PreferencesPage from "./page";
import { SettingsTestFrame } from "@/components/settings/settings-test-frame";

/**
 * BP-601, the shape BP-465 measured on the notifications screen. Strict Mode — what `next dev`
 * serves — runs the mount effect twice, so two reads are in flight; a superseded answer landing
 * after the save leaves the screen showing the opposite of what the server now holds.
 */

const { api } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), del: vi.fn() },
}));

vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { _id: "u1", username: "member" }, refreshUser: vi.fn() }),
}));

const LABEL = "Collapse empty columns";
const box = () => screen.getByLabelText(LABEL) as HTMLInputElement;

beforeEach(() => {
  vi.clearAllMocks();
  api.put.mockResolvedValue({});
});
afterEach(cleanup);

describe("the preferences page while its load effect is running twice", () => {
  it("does not paint a superseded read over the switch the reader has just turned off", async () => {
    let releaseSuperseded!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseSuperseded = resolve;
    });

    let call = 0;
    api.get.mockImplementation(() => {
      call += 1;
      // The same value in both runs: what separates them is not what they say but whether a
      // cleaned-up run's answer may land at all.
      return call === 1
        ? held.then(() => ({ collapseEmptyColumns: true }))
        : Promise.resolve({ collapseEmptyColumns: true });
    });

    render(
      <StrictMode>
        <SettingsTestFrame>
          <PreferencesPage />
        </SettingsTestFrame>
      </StrictMode>
    );

    await waitFor(() => expect(box().checked).toBe(true));

    await act(async () => {
      fireEvent.click(box());
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    });
    expect(api.put).toHaveBeenCalledWith("/api/users/me", { collapseEmptyColumns: false });
    expect(box().checked).toBe(false);

    await act(async () => {
      releaseSuperseded();
      await held;
    });

    await waitFor(() => expect(box().checked).toBe(false));
  });

  it("still shows the switch when the superseded read is the one that failed", async () => {
    let call = 0;
    api.get.mockImplementation(() => {
      call += 1;
      return call === 1
        ? Promise.reject(new Error("the read that was replaced"))
        : Promise.resolve({ collapseEmptyColumns: false });
    });

    render(
      <StrictMode>
        <SettingsTestFrame>
          <PreferencesPage />
        </SettingsTestFrame>
      </StrictMode>
    );

    await waitFor(() => expect(box().checked).toBe(false));
  });
});

describe("the preferences page's save", () => {
  it("holds a flipped switch in the save bar until it is saved, and discards it back", async () => {
    api.get.mockResolvedValue({ collapseEmptyColumns: true });
    render(
      <SettingsTestFrame>
        <PreferencesPage />
      </SettingsTestFrame>
    );
    await waitFor(() => expect(box().checked).toBe(true));

    await act(async () => {
      fireEvent.click(box());
    });
    expect(api.put).not.toHaveBeenCalled();
    expect(screen.getByText("1 unsaved change")).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    });
    expect(box().checked).toBe(true);

    await act(async () => {
      fireEvent.click(box());
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    });
    expect(api.put).toHaveBeenCalledWith("/api/users/me", { collapseEmptyColumns: false });
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });
});
