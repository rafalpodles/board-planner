// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { GithubWebhook } from "./GithubWebhook";

const { api, toast } = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), del: vi.fn() },
  toast: vi.fn(),
}));
vi.mock("@/hooks/use-api", () => ({ useApi: () => api }));
vi.mock("@/components/ui/Toast", () => ({ useToast: () => ({ toast, dismiss: vi.fn() }) }));

const ROUTE = "/api/projects/TEST/github/webhook-secret";
const ADDRESS = "https://acme.example/api/projects/p1/github/webhook";
const SECRET = "ab".repeat(32);
const NONE = { address: ADDRESS, configured: false, unreadable: false, syncs: true, createdAt: null, lastDelivery: null };
const SET = { ...NONE, configured: true, createdAt: "2027-01-02T10:00:00Z" };
const delivered = (result: string, over = {}) => ({ ...SET, lastDelivery: { at: "2027-01-02T10:00:00Z", event: "check_run", result, detail: "", ...over } });

const show = (answer: unknown = NONE, hasToken = true, maySync = true) => {
  api.get.mockResolvedValue(answer);
  return render(<GithubWebhook projectId="TEST" hasToken={hasToken} maySync={maySync} />);
};
const shown = (label: string) => screen.queryByRole("group", { name: label })?.querySelector("code")?.textContent;
const lastDelivery = async () => (await screen.findByText("Last delivery:")).closest("p")!.textContent;

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("Settings → GitHub → Webhook (BP-1256)", () => {
  it("makes the secret, shows it once beside the address, and says no delivery came yet", async () => {
    const view = show();
    api.post.mockResolvedValue({ ...SET, secret: SECRET });
    fireEvent.click(await screen.findByRole("button", { name: "Set Up Webhook" }));

    expect((await screen.findByRole("group", { name: "Secret" })).textContent).toContain(SECRET);
    expect(shown("Payload URL")).toBe(ADDRESS);
    expect(await lastDelivery()).toBe("Last delivery: never");
    expect(screen.getByRole("link", { name: "How to Set It Up" }).getAttribute("href")).toMatch(/\/integrations\/#a-webhook-from-github$/);
    expect(api.post).toHaveBeenCalledExactlyOnceWith(ROUTE, {});

    view.unmount();
    show(SET);
    expect(await screen.findByRole("group", { name: "Payload URL" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Secret" })).toBeNull();
  });

  it("says when the last delivery came and what it did, and reads it again when the person comes back from GitHub", async () => {
    show(SET);
    expect(await lastDelivery()).toBe("Last delivery: never");

    api.get.mockResolvedValue(delivered("ping", { event: "ping" }));
    fireEvent.focus(window);
    await waitFor(async () => expect(await lastDelivery()).toMatch(/2 Jan.*\(ping\)\. The webhook works\.$/));

    api.get.mockResolvedValue(delivered("failed", { detail: "GitHub answered 404" }));
    fireEvent.focus(window);
    await waitFor(async () => expect(await lastDelivery()).toMatch(/GitHub could not be read\. GitHub answered 404\.$/));
  });

  it("keeps the secret on screen while the delivery is read again", async () => {
    show();
    api.post.mockResolvedValue({ ...SET, secret: SECRET });
    fireEvent.click(await screen.findByRole("button", { name: "Set Up Webhook" }));
    await screen.findByRole("group", { name: "Secret" });

    api.get.mockResolvedValue(delivered("ping"));
    fireEvent.focus(window);
    await waitFor(async () => expect(await lastDelivery()).toContain("The webhook works"));
    expect(shown("Secret")).toBe(SECRET);
  });

  it("asks before replacing and before removing", async () => {
    show(SET);
    fireEvent.click(await screen.findByRole("button", { name: "Replace Secret" }));
    expect(api.post).not.toHaveBeenCalled();
    api.post.mockResolvedValue({ ...SET, secret: SECRET });
    fireEvent.click(within(screen.getByRole("dialog", { name: "Replace Webhook Secret" })).getByRole("button", { name: "Replace" }));
    expect((await screen.findByRole("group", { name: "Secret" })).textContent).toContain(SECRET);

    fireEvent.click(screen.getByRole("button", { name: "Remove Webhook" }));
    expect(api.del).not.toHaveBeenCalled();
    api.del.mockResolvedValue(NONE);
    fireEvent.click(within(screen.getByRole("dialog", { name: "Remove Webhook" })).getByRole("button", { name: "Remove" }));
    expect(await screen.findByRole("button", { name: "Set Up Webhook" })).toBeTruthy();
    expect(api.del).toHaveBeenCalledExactlyOnceWith(ROUTE);
    expect(screen.queryByRole("group", { name: "Secret" })).toBeNull();
  });

  it("is not offered before there is a token, but one already set up can still be removed", async () => {
    const view = show(NONE, false);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(view.container.textContent).toBe("");

    view.unmount();
    show(SET, false);
    expect(await screen.findByRole("button", { name: "Remove Webhook" })).toBeTruthy();
  });

  it("says so on an instance that does not know its address, and offers no secret", async () => {
    show({ ...NONE, address: null });
    expect(await screen.findByText("The operator must set this instance's address first.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Set Up Webhook" })).toBeNull();
  });

  it("offers no new secret on such an instance either, since the screen could not show it", async () => {
    show({ ...SET, address: null });
    expect(await screen.findByRole("button", { name: "Remove Webhook" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Replace Secret" })).toBeNull();
  });

  it("says how to catch up by hand only where the background sync is off", async () => {
    show({ ...delivered("paused"), syncs: false });
    expect(await lastDelivery()).toMatch(/GitHub's rate limit is reached\. Press Sync Pull Requests Now\.$/);

    cleanup();
    show(delivered("paused"));
    expect(await lastDelivery()).toMatch(/GitHub's rate limit is reached\.$/);
  });

  it("names no button to somebody who may not sync", async () => {
    show({ ...delivered("paused"), syncs: false }, true, false);
    expect(await lastDelivery()).toMatch(/rate limit is reached\. Ask an owner to sync pull requests\.$/);
  });

  it("says that a stored secret can no longer be read", async () => {
    show({ ...SET, unreadable: true });
    expect((await screen.findByRole("alert")).textContent).toBe("Every delivery is refused: the stored secret cannot be read. Replace it.");
  });

  it("does not say to replace an unreadable one where that cannot be done", async () => {
    show({ ...SET, unreadable: true, address: null });
    expect((await screen.findByRole("alert")).textContent).not.toContain("Replace");
  });

  it("tells a screen reader what was copied", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn(async () => {}) } });
    show(SET);
    const group = await screen.findByRole("group", { name: "Payload URL" });
    fireEvent.click(within(group).getByRole("button", { name: "Copy Payload URL" }));
    await waitFor(() => expect(group.querySelector("[aria-live=polite]")!.textContent).toBe("Payload URL copied"));
    vi.unstubAllGlobals();
  });

  it("offers the read again when it failed, and says why a secret could not be made", async () => {
    api.get.mockRejectedValueOnce(new Error("offline"));
    render(<GithubWebhook projectId="TEST" hasToken maySync />);
    api.get.mockResolvedValue(NONE);
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));

    api.post.mockRejectedValue(new Error("ENCRYPTION_KEY is not configured"));
    fireEvent.click(await screen.findByRole("button", { name: "Set Up Webhook" }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("ENCRYPTION_KEY is not configured", "error"));
  });
});
