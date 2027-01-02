// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Trigger } from "@/hooks/use-trigger-autocomplete";
import { AutocompleteTextarea } from "./AutocompleteTextarea";

const TRIGGERS: Trigger[] = [
  { name: "person", pattern: /@(\w*)$/, suggest: () => [{ id: "1", insert: "@maya", label: "maya" }] },
  { name: "task", pattern: /BP-(\d*)$/, suggest: () => [{ id: "2", insert: "BP-12", label: "BP-12" }] },
];

function Field({ store = (value: string) => value }: { store?: (value: string) => string }) {
  const [value, setValue] = useState("");
  return <AutocompleteTextarea value={value} onChange={(next) => setValue(store(next))} triggers={TRIGGERS} aria-label="Text" />;
}

const field = () => screen.getByLabelText<HTMLTextAreaElement>("Text");

async function typed(before: string, after: string) {
  const textarea = field();
  textarea.focus();
  textarea.value = "";
  fireEvent.input(textarea, { target: { value: before + after, selectionStart: before.length, selectionEnd: before.length } });
  return screen.findByRole("option");
}

describe("the caret after a suggestion is picked (BP-1337)", () => {
  beforeEach(() => void vi.stubGlobal("requestAnimationFrame", () => 0));
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each([
    ["a person", "hi @m", "hi @maya "],
    ["a task", "see BP-1", "see BP-12 "],
  ])("is behind %s as soon as the text is there, without waiting for a frame", async (_what, before, picked) => {
    render(<Field />);
    await typed(before, " and the rest");

    fireEvent.keyDown(field(), { key: "Enter" });

    expect(field().value).toBe(`${picked} and the rest`);
    expect([field().selectionStart, field().selectionEnd]).toEqual([picked.length, picked.length]);
  });

  it("is there for a pick with the pointer too, and the field has the focus", async () => {
    render(<Field />);
    const option = await typed("hi @m", " and the rest");
    field().blur();

    fireEvent.mouseDown(option);

    expect(field().selectionStart).toBe("hi @maya ".length);
    expect(document.activeElement).toBe(field());
  });

  it("is there when the field's owner stores the text differently", async () => {
    render(<Field store={(value) => value.toUpperCase()} />);
    await typed("hi @m", " and the rest");

    fireEvent.keyDown(field(), { key: "Enter" });

    expect(field().value).toBe("HI @MAYA  AND THE REST");
    expect(field().selectionStart).toBe("hi @maya ".length);
  });

  it("is moved once: what is typed next, and elsewhere, stays where it was typed", async () => {
    render(<Field />);
    await typed("hi @m", " and the rest");
    fireEvent.keyDown(field(), { key: "Enter" });

    fireEvent.input(field(), { target: { value: "Xhi @maya  and the rest", selectionStart: 1, selectionEnd: 1 } });

    expect(field().selectionStart).toBe(1);
  });
});
