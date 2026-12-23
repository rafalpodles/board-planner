// @vitest-environment happy-dom
import { describe, it, expect, afterEach } from "vitest";
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Tabs, TabPanel } from "./Tabs";

afterEach(cleanup);

type Id = "agents" | "gates" | "steps";

function Harness({ counts = false }: { counts?: boolean }) {
  const [tab, setTab] = useState<Id>("agents");
  const ids: Id[] = ["agents", "gates", "steps"];
  return (
    <>
      <Tabs
        label="Catalog"
        idBase="catalog"
        value={tab}
        onChange={setTab}
        tabs={ids.map((id, i) => ({
          id,
          label: id[0].toUpperCase() + id.slice(1),
          count: counts ? i : undefined,
        }))}
      />
      {ids.map((id) => (
        <TabPanel key={id} idBase="catalog" id={id} selected={tab === id}>
          <input aria-label={`${id} draft`} />
        </TabPanel>
      ))}
    </>
  );
}

const tab = (name: string) => screen.getByRole("tab", { name: new RegExp(`^${name}`) });

describe("Tabs", () => {
  it("is a named tablist whose tabs control their panels", () => {
    render(<Harness />);

    expect(screen.getByRole("tablist", { name: "Catalog" })).toBeTruthy();
    const agents = tab("Agents");
    expect(agents.getAttribute("aria-selected")).toBe("true");
    expect(agents.getAttribute("aria-controls")).toBe("catalog-agents");
    expect(tab("Gates").getAttribute("aria-selected")).toBe("false");

    const panel = screen.getByRole("tabpanel", { name: "Agents" });
    expect(panel.id).toBe("catalog-agents");
  });

  it("puts only the selected tab in the tab order", () => {
    render(<Harness />);

    expect(tab("Agents").tabIndex).toBe(0);
    expect(tab("Gates").tabIndex).toBe(-1);
    expect(tab("Steps").tabIndex).toBe(-1);
  });

  it("moves and selects with the arrow keys, wrapping at both ends", () => {
    render(<Harness />);

    fireEvent.keyDown(tab("Agents"), { key: "ArrowRight" });
    expect(tab("Gates").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Gates"));

    fireEvent.keyDown(tab("Gates"), { key: "ArrowRight" });
    fireEvent.keyDown(tab("Steps"), { key: "ArrowRight" });
    expect(document.activeElement).toBe(tab("Agents"));

    fireEvent.keyDown(tab("Agents"), { key: "ArrowLeft" });
    expect(tab("Steps").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Steps"));
  });

  it("jumps to the first and last tab with Home and End", () => {
    render(<Harness />);

    fireEvent.keyDown(tab("Agents"), { key: "End" });
    expect(document.activeElement).toBe(tab("Steps"));
    fireEvent.keyDown(tab("Steps"), { key: "Home" });
    expect(document.activeElement).toBe(tab("Agents"));
    expect(tab("Agents").getAttribute("aria-selected")).toBe("true");
  });

  it("keeps the arrow keys from scrolling the page while it moves between tabs", () => {
    render(<Harness />);

    expect(fireEvent.keyDown(tab("Agents"), { key: "ArrowRight" })).toBe(false);
    expect(fireEvent.keyDown(tab("Gates"), { key: "End" })).toBe(false);
  });

  it("ignores other keys", () => {
    render(<Harness />);

    const event = fireEvent.keyDown(tab("Agents"), { key: "ArrowDown" });
    expect(event).toBe(true);
    expect(tab("Agents").getAttribute("aria-selected")).toBe("true");
  });

  it("keeps every panel mounted, hiding the others, so nothing typed is lost", () => {
    render(<Harness />);

    const draft = screen.getByLabelText("agents draft") as HTMLInputElement;
    fireEvent.change(draft, { target: { value: "half a thought" } });

    fireEvent.click(tab("Gates"));
    expect(document.getElementById("catalog-agents")!.hidden).toBe(true);
    expect(document.getElementById("catalog-gates")!.hidden).toBe(false);

    fireEvent.click(tab("Agents"));
    expect((screen.getByLabelText("agents draft") as HTMLInputElement).value).toBe("half a thought");
  });

  it("puts a count after the label, where a name match still starts with the label", () => {
    render(<Harness counts />);

    expect(screen.getByRole("tab", { name: "Gates 1" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Agents 0" })).toBeTruthy();
  });
});
