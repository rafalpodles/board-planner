// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FilePicker } from "./FilePicker";

afterEach(cleanup);

function choose(input: HTMLElement, ...names: string[]) {
  const files = names.map((name) => new File(["x"], name, { type: "text/csv" }));
  Object.defineProperty(input, "files", { configurable: true, value: files });
  fireEvent.change(input);
}

describe("FilePicker", () => {
  it("is the native file input, named by its visible label and described by the chosen file", () => {
    render(<FilePicker label="Import file" accept=".csv" onChange={() => {}} />);

    const input = screen.getByLabelText("Import file") as HTMLInputElement;
    expect(input.type).toBe("file");
    expect(input.accept).toBe(".csv");
    expect(screen.getByText("No file chosen").id).toBe(input.getAttribute("aria-describedby"));
  });

  it("shows the chosen file's name beside the button and hands the event on", () => {
    const onChange = vi.fn();
    render(<FilePicker label="Import file" onChange={onChange} />);

    choose(screen.getByLabelText("Import file"), "plan.csv");

    expect(onChange).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("file-picker-name").textContent).toBe("plan.csv");
  });

  it("goes back to no file when the choice is cancelled", () => {
    render(<FilePicker label="Import file" />);
    const input = screen.getByLabelText("Import file");

    choose(input, "plan.csv");
    choose(input);

    expect(screen.getByTestId("file-picker-name").textContent).toBe("No file chosen");
  });

  it("lets the caller say which name to show", () => {
    render(<FilePicker label="Import file" fileName="already-imported.csv" />);

    expect(screen.getByTestId("file-picker-name").textContent).toBe("already-imported.csv");
  });

  it("draws a secondary button over which the input lies, and passes the input's own attributes on", () => {
    render(<FilePicker aria-label="Project export file" data-testid="export-file" disabled />);

    const input = screen.getByTestId("export-file") as HTMLInputElement;
    expect(input).toBe(screen.getByLabelText("Project export file"));
    expect(input.disabled).toBe(true);
    expect(input.className.split(/\s+/)).toEqual(expect.arrayContaining(["peer", "absolute", "inset-0", "opacity-0"]));
    const button = screen.getByText("Choose File");
    expect(button.getAttribute("aria-hidden")).toBe("true");
    expect(button.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["border-border", "pointer-events-none", "peer-focus-visible:outline-primary"]),
    );
  });
});

describe("FilePicker cleared by its caller", () => {
  it("forgets the name when the caller empties the input to allow the same file again", () => {
    render(
      <FilePicker
        label="Export file"
        onClick={(event) => {
          event.currentTarget.value = "";
        }}
      />
    );
    const input = screen.getByLabelText("Export file");
    choose(input, "board.ndjson.gz");
    expect(screen.getByTestId("file-picker-name").textContent).toBe("board.ndjson.gz");

    fireEvent.click(input);

    expect(screen.getByTestId("file-picker-name").textContent).toBe("No file chosen");
  });

  it("opens from its visible label too", () => {
    render(<FilePicker label="Import file" />);
    expect(screen.getByText("Import file").tagName).toBe("LABEL");
    expect(screen.getByText("Import file").getAttribute("for")).toBe(screen.getByLabelText("Import file").id);
  });
});

describe("FilePicker opened again", () => {
  it("keeps the name when nothing emptied the input, as a cancelled dialog leaves it", () => {
    render(<FilePicker label="Import file" />);
    const input = screen.getByLabelText("Import file") as HTMLInputElement;
    choose(input, "plan.csv");
    Object.defineProperty(input, "value", { configurable: true, get: () => "C:\\fakepath\\plan.csv", set: () => {} });

    fireEvent.click(input);

    expect(screen.getByTestId("file-picker-name").textContent).toBe("plan.csv");
  });
});
