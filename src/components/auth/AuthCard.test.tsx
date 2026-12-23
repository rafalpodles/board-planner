// @vitest-environment happy-dom
import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { AuthCard } from "./AuthCard";

afterEach(cleanup);

describe("AuthCard (BP-1203)", () => {
  it("puts the mark above one title-xl heading inside a 400px card at the container radius", () => {
    const { container } = render(
      <AuthCard title="Forgot your password?" lead="We will email you a link.">
        <button>Send the link</button>
      </AuthCard>
    );

    const heading = screen.getByRole("heading", { level: 1, name: "Forgot your password?" });
    expect(heading.className).toContain("text-title-xl");
    const card = heading.closest(".rounded-container")!;
    expect(card.className).toContain("p-8");
    expect(card.parentElement!.className).toContain("max-w-[400px]");
    const mark = container.querySelector("img")!;
    expect(mark.getAttribute("alt")).toBe("Board Planner");
    expect(card.className).toContain("wrap-anywhere");
    expect(mark.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText("We will email you a link.").tagName).toBe("P");
    expect(screen.getByText("We will email you a link.").className).toContain("text-text-muted");
    expect(card.contains(screen.getByRole("button", { name: "Send the link" }))).toBe(true);
  });

  it("announces a finished step as a status, heading and lead together", () => {
    render(<AuthCard role="status" title="Your password is set" lead="Sign in with your new password." />);

    const status = screen.getByRole("status");
    expect(status.textContent).toContain("Your password is set");
    expect(status.textContent).toContain("Sign in with your new password.");
  });

  it("keeps a lead that is markup as given, and puts the footer under the card", () => {
    render(
      <AuthCard testId="enrol" title="Connect this machine?" lead={<p role="alert">Expired</p>} footer="Connecting as Ada." />
    );

    expect(screen.getByRole("alert").textContent).toBe("Expired");
    const card = screen.getByRole("heading", { level: 1 }).closest(".rounded-container")!;
    const footer = screen.getByText("Connecting as Ada.");
    expect(card.contains(footer)).toBe(false);
    expect(screen.getByTestId("enrol").contains(footer)).toBe(true);
  });
});
