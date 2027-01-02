// @vitest-environment happy-dom
import { describe, it, expect, afterEach, vi } from "vitest";
import { useState } from "react";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { Textarea } from "./Textarea";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Textarea uploads (BP-921)", () => {
  it("shows why an upload was refused, and clears it on the next attempt", async () => {
    let refuse = true;
    const upload = async () => {
      if (refuse) throw new Error("This organisation has used 5120 MB of its 5120 MB.");
      return "![ok](/api/uploads/1)";
    };
    render(<Textarea label="Description" onFileUpload={upload} />);
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["x"], "plan.png", { type: "image/png" });

    fireEvent.change(input, { target: { files: [file] } });
    expect((await screen.findByRole("alert")).textContent).toBe("This organisation has used 5120 MB of its 5120 MB.");

    refuse = false;
    fireEvent.change(input, { target: { files: [file] } });
    await screen.findByDisplayValue(/!\[ok\]/);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("names the attach button for a screen reader", () => {
    render(<Textarea onFileUpload={async () => ""} />);
    expect(screen.getByRole("button", { name: "Attach a file" })).toBeTruthy();
  });
});

describe("the caret after a file is attached (BP-1337)", () => {
  it("is behind the file's text as soon as that text is there, without waiting for a frame", async () => {
    vi.stubGlobal("requestAnimationFrame", () => 0);
    function Field() {
      const [value, setValue] = useState("before after");
      return <Textarea label="Description" value={value} onChange={(e) => setValue(e.target.value)} onFileUpload={async () => "![ok](/u/1)"} />;
    }
    render(<Field />);
    const field = screen.getByLabelText<HTMLTextAreaElement>("Description");
    field.setSelectionRange(7, 7);

    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(["x"], "a.png")] } });
    await screen.findByDisplayValue(/!\[ok\]/);

    expect(field.value).toBe("before ![ok](/u/1)\nafter");
    expect(field.selectionStart).toBe("before ![ok](/u/1)\n".length);
    expect(field.selectionEnd).toBe(field.selectionStart);
    expect(document.activeElement).toBe(field);
  });
});
