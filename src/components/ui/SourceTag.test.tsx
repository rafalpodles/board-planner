// @vitest-environment happy-dom
import { afterEach, describe, it, expect } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { AI_TAG_TITLE, ActivitySourceTag, AiTag, SourceTag } from "./SourceTag";

afterEach(cleanup);

describe("SourceTag", () => {
  it("is an image named by its whole sentence, with the short label as its text", () => {
    render(<SourceTag title="Through MCP: Notion">MCP</SourceTag>);
    const tag = screen.getByRole("img", { name: "Through MCP: Notion" });
    expect(tag.textContent).toBe("MCP");
    expect(tag.getAttribute("title")).toBe("Through MCP: Notion");
    expect(tag.getAttribute("aria-label")).toBe("Through MCP: Notion");
    expect(tag.className).toContain("rounded-tag");
    expect(tag.className).toContain("text-micro");
    expect(tag.className).toContain("uppercase");
  });

  it("keeps its role and sentence whatever its caller passes", () => {
    const passed = { role: "button", "aria-label": "Something else" } as Record<string, string>;
    render(<SourceTag title="By a worker" {...passed}>Worker</SourceTag>);
    expect(screen.getByRole("img", { name: "By a worker" }).getAttribute("aria-label")).toBe("By a worker");
  });

  it("tints a machine primary and leaves a person neutral", () => {
    const { rerender } = render(<SourceTag title="By a worker">Worker</SourceTag>);
    expect(screen.getByRole("img").className).toContain("text-primary-on-tint");
    rerender(<SourceTag title="Through the web app" machine={false}>Web</SourceTag>);
    expect(screen.getByRole("img").className).not.toContain("text-primary");
    expect(screen.getByRole("img").className).toContain("text-text-muted");
  });
});

describe("AiTag", () => {
  it("says AI and names itself as written by a model", () => {
    render(<AiTag />);
    const tag = screen.getByRole("img", { name: AI_TAG_TITLE });
    expect(tag.textContent).toBe("AI");
    expect(tag.getAttribute("data-testid")).toBe("ai-badge");
    expect(AI_TAG_TITLE).toBe("Written by an AI model, not a person");
  });

  it("takes another sentence where the AI is a tool rather than an author", () => {
    render(<AiTag title="Uses an AI model" />);
    expect(screen.getByRole("img", { name: "Uses an AI model" }).textContent).toBe("AI");
  });
});

describe("ActivitySourceTag", () => {
  it.each([
    ["web-ui", undefined, "Web", "Through the web app"],
    ["mcp", "Notion", "MCP", "Through MCP: Notion"],
    ["pm-agent", "openai/gpt-6-luna", "PM Agent", "By the PM agent (openai/gpt-6-luna)"],
    ["worker", "rpo-mbp", "Worker", "By the worker rpo-mbp"],
    ["api", undefined, "API", "Through the API"],
    ["system", undefined, "System", "By Board Planner itself, with nobody acting"],
  ])("names %s and says more on hover", (source, detail, label, title) => {
    render(<ActivitySourceTag source={source} detail={detail} />);
    const badge = screen.getByRole("img", { name: title });
    expect(badge.textContent).toBe(label);
    expect(badge.getAttribute("title")).toBe(title);
  });

  it("reads an entry with no source as legacy", () => {
    render(<ActivitySourceTag />);
    expect(screen.getByTestId("source-badge").getAttribute("data-source")).toBe("legacy");
  });

  it("says an edit came through another door", () => {
    render(<ActivitySourceTag source="mcp" detail="Notion" edited />);
    const badge = screen.getByRole("img", { name: "Last edited through MCP: Notion" });
    expect(badge.textContent).toBe("Edited · MCP");
    expect(badge.hasAttribute("data-edited")).toBe(true);
  });

  it("tells a machine apart from a person by its colour", () => {
    const { rerender } = render(<ActivitySourceTag source="web-ui" />);
    expect(screen.getByTestId("source-badge").className).not.toContain("text-primary");
    expect(screen.getByTestId("source-badge").hasAttribute("data-edited")).toBe(false);
    rerender(<ActivitySourceTag source="worker" />);
    expect(screen.getByTestId("source-badge").className).toContain("text-primary-on-tint");
  });
});
