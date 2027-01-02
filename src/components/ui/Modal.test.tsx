// @vitest-environment happy-dom
import { useRef } from "react";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, act, fireEvent, within } from "@testing-library/react";
import { Modal } from "./Modal";
import { closeOpenLayers, tabbablesWithin } from "@/lib/focus-trap";

afterEach(cleanup);

function renderModal(over: Partial<React.ComponentProps<typeof Modal>> = {}) {
  return render(
    <Modal open onClose={() => {}} title="Edit Sprint" {...over}>
      <input aria-label="Name" />
      <button>Save</button>
    </Modal>
  );
}

describe("what a dialog is about", () => {
  it("is described by the element it points at, when it points at one", () => {
    render(
      <Modal open onClose={() => {}} title="Remove member" describedBy="why">
        <p id="why">They will lose access to every task.</p>
      </Modal>
    );

    expect(
      screen.getByRole("dialog", { name: "Remove member", description: "They will lose access to every task." })
    ).toBeTruthy();
  });

  it("has no description to read when it points at nothing", () => {
    renderModal();

    expect(screen.getByRole("dialog").getAttribute("aria-describedby")).toBeNull();
  });
});

function press(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    document.dispatchEvent(event);
  });
  return event;
}

function clickScrim(container: HTMLElement) {
  const scrim = container.firstElementChild!;
  fireEvent.mouseDown(scrim);
  fireEvent.mouseUp(scrim);
  fireEvent.click(scrim);
}

function blurEverything() {
  act(() => (document.activeElement as HTMLElement | null)?.blur());
}

function Trigger({ open }: { open: boolean }) {
  return (
    <>
      <button>Open sprint</button>
      <Modal open={open} onClose={() => {}} title="Edit Sprint">
        <button>Save</button>
      </Modal>
    </>
  );
}

describe("Modal, as a dialog", () => {
  it("announces itself as a modal dialog named by its title", () => {
    renderModal();
    const dialog = screen.getByRole("dialog", { name: "Edit Sprint" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
  });

  it("still carries a name while the title is being fetched", () => {
    render(
      <Modal open onClose={() => {}} title="" size="xl">
        <p>Loading</p>
      </Modal>
    );
    expect(screen.getByRole("dialog", { name: /\S/ })).toBeTruthy();
  });

  it("names the close button for anyone who cannot see the glyph", () => {
    const onClose = vi.fn();
    renderModal({ onClose });
    const close = screen.getByRole("button", { name: /close/i });
    act(() => close.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("moves focus into the dialog when it opens", () => {
    renderModal();
    const dialog = screen.getByRole("dialog");
    expect(dialog.contains(document.activeElement)).toBe(true);
  });
});

describe("Modal focus return", () => {
  it("returns focus to the element that opened it", () => {
    const { rerender } = render(<Trigger open={false} />);
    const trigger = screen.getByRole("button", { name: "Open sprint" });
    trigger.focus();

    rerender(<Trigger open />);
    expect(document.activeElement).not.toBe(trigger);

    rerender(<Trigger open={false} />);
    expect(document.activeElement).toBe(trigger);
  });

  it("does not dump focus on the document body when nothing opened it", () => {
    const bodyFocus = vi.spyOn(document.body, "focus");
    const { rerender } = render(<Trigger open={false} />);
    blurEverything();

    rerender(<Trigger open />);
    rerender(<Trigger open={false} />);

    expect(bodyFocus).not.toHaveBeenCalled();
    bodyFocus.mockRestore();
  });

  it("hands focus to returnFocusTo when the dialog was opened by a shortcut", () => {
    function Shortcut({ open }: { open: boolean }) {
      const newTask = useRef<HTMLButtonElement>(null);
      return (
        <>
          <button ref={newTask}>New task</button>
          <Modal open={open} onClose={() => {}} title="New task" returnFocusTo={newTask}>
            <button>Create</button>
          </Modal>
        </>
      );
    }
    const { rerender } = render(<Shortcut open={false} />);
    blurEverything();

    rerender(<Shortcut open />);
    rerender(<Shortcut open={false} />);

    expect(document.activeElement).toBe(screen.getByRole("button", { name: "New task" }));
  });

  it("prefers the real trigger over returnFocusTo when there was one", () => {
    function Both({ open }: { open: boolean }) {
      const fallback = useRef<HTMLButtonElement>(null);
      return (
        <>
          <button ref={fallback}>Fallback</button>
          <button>Clicked me</button>
          <Modal open={open} onClose={() => {}} title="New task" returnFocusTo={fallback}>
            <button>Create</button>
          </Modal>
        </>
      );
    }
    const { rerender } = render(<Both open={false} />);
    const clicked = screen.getByRole("button", { name: "Clicked me" });
    clicked.focus();

    rerender(<Both open />);
    rerender(<Both open={false} />);

    expect(document.activeElement).toBe(clicked);
  });
});

describe("Modal focus trap", () => {
  it("wraps Tab from the last control back to the first", () => {
    renderModal();
    const save = screen.getByRole("button", { name: "Save" });
    save.focus();

    const event = press("Tab");
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /close/i }));
  });

  it("wraps Shift+Tab from the first control back to the last", () => {
    renderModal();
    screen.getByRole("button", { name: /close/i }).focus();

    const event = press("Tab", { shiftKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Save" }));
  });

  it("keeps Shift+Tab off the dialog itself from escaping to the page behind", () => {
    renderModal();
    const dialog = screen.getByRole("dialog");
    dialog.focus();

    press("Tab", { shiftKey: true });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Save" }));
  });

  it("pulls focus back in when it has drifted outside", () => {
    renderModal();
    blurEverything();

    press("Tab");
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /close/i }));
  });
});

// The task detail keeps both tab panels mounted and hides the inactive one, so the
// trap has to end at the last control the user can actually see
describe("Modal focus trap, against controls that are not on screen", () => {
  function renderTaskDetailShape() {
    return render(
      <Modal open onClose={() => {}} title="CP-185" size="xl">
        <div role="tabpanel">
          <textarea aria-label="Comment" />
        </div>
        <div role="tabpanel" hidden>
          <button>Show all 12 entries</button>
        </div>
        <div style={{ display: "none" }}>
          <button>Collapsed action</button>
        </div>
      </Modal>
    );
  }

  it("wraps Tab from the last visible control instead of letting focus escape", () => {
    renderTaskDetailShape();
    screen.getByRole("textbox", { name: "Comment" }).focus();

    const event = press("Tab");
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /close/i }));
  });

  it("sends Shift+Tab to the last visible control, never into a hidden panel", () => {
    renderTaskDetailShape();
    screen.getByRole("button", { name: /close/i }).focus();

    press("Tab", { shiftKey: true });
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Comment" }));
  });
});

describe("Modal focus trap, around a <details>", () => {
  function renderWithDetails() {
    return render(
      <Modal open onClose={() => {}} title="Import Tasks">
        <textarea aria-label="Markdown" />
        <details>
          <summary>Format instructions</summary>
          <a href="/docs/format">Full format reference</a>
        </details>
      </Modal>
    );
  }

  it("treats the summary as the tabbable it is", () => {
    renderWithDetails();
    screen.getByText("Format instructions").focus();

    const event = press("Tab");
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /close/i }));
  });

  it("skips the links a collapsed details is hiding", () => {
    renderWithDetails();
    screen.getByRole("button", { name: /close/i }).focus();

    press("Tab", { shiftKey: true });
    expect(document.activeElement).toBe(screen.getByText("Format instructions"));
  });
});

describe("Modal chrome", () => {
  it("keeps the title row out of the scrolling body", () => {
    const { container } = render(
      <Modal open onClose={() => {}} title="Edit Sprint">
        <p>Body</p>
      </Modal>
    );
    const scroller = container.querySelector(".overflow-y-auto")!;
    expect(scroller.contains(screen.getByText("Body"))).toBe(true);
    expect(scroller.contains(screen.getByRole("heading", { name: "Edit Sprint" }))).toBe(
      false
    );
    expect(scroller.contains(screen.getByRole("button", { name: /close/i }))).toBe(false);
  });
});

describe("Modal scroll container as a tab stop", () => {
  it("is not a tab stop when its content does not overflow", () => {
    const { container } = renderModal();
    const scroller = container.querySelector(".overflow-y-auto")!;
    expect(scroller.getAttribute("tabindex")).toBeNull();
  });

  it("becomes a tab stop once its content overflows", () => {
    const { container, rerender } = renderModal();
    const scroller = container.querySelector(".overflow-y-auto")!;
    Object.defineProperty(scroller, "scrollHeight", { value: 800, configurable: true });
    Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });

    act(() => {
      rerender(
        <Modal open onClose={() => {}} title="Edit Sprint">
          <input aria-label="Name" />
          <button>Save</button>
        </Modal>
      );
    });

    expect(scroller.getAttribute("tabindex")).toBe("0");
  });
});

describe("Modal dismissal, still intact", () => {
  it("closes on Escape", () => {
    const onClose = vi.fn();
    renderModal({ onClose });
    press("Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // BP-1106: a comment box in the task modal closes its suggestion list on Escape, and the modal,
  // its draft with it, went too
  it("leaves Escape to a field inside that has already answered it", () => {
    const onClose = vi.fn();
    render(
      <Modal open onClose={onClose} title="A task">
        <textarea aria-label="Comment" onKeyDown={(e) => e.key === "Escape" && e.preventDefault()} />
        <input aria-label="Title" />
      </Modal>
    );

    const escape = (field: HTMLElement) =>
      act(() => {
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
    escape(screen.getByLabelText("Comment"));
    expect(onClose).not.toHaveBeenCalled();

    escape(screen.getByLabelText("Title"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on a scrim click but not on a click inside", () => {
    const onClose = vi.fn();
    const { container } = renderModal({ onClose });
    clickScrim(container);
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => screen.getByRole("dialog").click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // The browser names the scrim as the target of this click: it is what both ends have in common
  it("stays when a press began inside and was let go beside it, as a selection dragged too far is", () => {
    const onClose = vi.fn();
    const { container } = renderModal({ onClose });
    clickScrim(container);
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.mouseDown(screen.getByLabelText("Name"));
    fireEvent.mouseUp(container.firstElementChild!);
    fireEvent.click(container.firstElementChild!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("stays when a press began beside it and was let go inside", () => {
    const onClose = vi.fn();
    const { container } = renderModal({ onClose });
    fireEvent.mouseDown(container.firstElementChild!);
    fireEvent.mouseUp(screen.getByLabelText("Name"));
    fireEvent.click(container.firstElementChild!);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes from the header button", () => {
    const onClose = vi.fn();
    renderModal({ onClose });
    act(() => screen.getByRole("button", { name: "Close dialog" }).click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("locks body scroll while open and releases it on close", () => {
    const { rerender } = render(<Trigger open />);
    expect(document.body.style.overflow).toBe("hidden");

    rerender(<Trigger open={false} />);
    expect(document.body.style.overflow).toBe("");
  });
});

describe("Stacked modals", () => {
  function Nested({
    innerOpen,
    onInnerClose,
    onOuterClose,
  }: {
    innerOpen: boolean;
    onInnerClose: () => void;
    onOuterClose: () => void;
  }) {
    return (
      <Modal open onClose={onOuterClose} title="Task">
        <button>Add child</button>
        <Modal open={innerOpen} onClose={onInnerClose} title="New Child">
          <button>Create</button>
        </Modal>
      </Modal>
    );
  }

  it("lets only the innermost dialog answer Escape", () => {
    const onInnerClose = vi.fn();
    const onOuterClose = vi.fn();
    render(
      <Nested innerOpen onInnerClose={onInnerClose} onOuterClose={onOuterClose} />
    );

    press("Escape");
    expect(onInnerClose).toHaveBeenCalledTimes(1);
    expect(onOuterClose).not.toHaveBeenCalled();
  });

  it("ignores a scrim click on the dialog underneath", () => {
    const onOuterClose = vi.fn();
    const { container } = render(
      <Nested innerOpen onInnerClose={() => {}} onOuterClose={onOuterClose} />
    );

    clickScrim(container);
    expect(onOuterClose).not.toHaveBeenCalled();
  });

  it("wraps Tab inside the innermost dialog, never back out to the outer one", () => {
    render(<Nested innerOpen onInnerClose={() => {}} onOuterClose={() => {}} />);
    const inner = screen.getByRole("dialog", { name: "New Child" });

    screen.getByRole("button", { name: "Create" }).focus();
    const event = press("Tab");

    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(
      within(inner).getByRole("button", { name: /close/i })
    );
  });

  it("keeps body scroll locked while the outer dialog stays open", () => {
    const { rerender } = render(
      <Nested innerOpen onInnerClose={() => {}} onOuterClose={() => {}} />
    );
    rerender(
      <Nested innerOpen={false} onInnerClose={() => {}} onOuterClose={() => {}} />
    );
    expect(document.body.style.overflow).toBe("hidden");
  });

  // Two dialogs side by side share z-50, so the one further down the DOM is the one
  // on screen — whichever order they happened to be opened in
  it("gives Escape to the sibling painted in front, not the one opened last", () => {
    const onFirstClose = vi.fn();
    const onSecondClose = vi.fn();
    function Siblings({ firstOpen }: { firstOpen: boolean }) {
      return (
        <>
          <Modal open={firstOpen} onClose={onFirstClose} title="Behind">
            <button>A</button>
          </Modal>
          <Modal open onClose={onSecondClose} title="In front">
            <button>B</button>
          </Modal>
        </>
      );
    }

    const { rerender } = render(<Siblings firstOpen={false} />);
    rerender(<Siblings firstOpen />);

    press("Escape");
    expect(onSecondClose).toHaveBeenCalledTimes(1);
    expect(onFirstClose).not.toHaveBeenCalled();
  });
});

// The task detail draws its own top bar — breadcrumb, status, close — so the
// modal's header would be a second one sitting above it
describe("Modal, bare", () => {
  it("drops its header but stays a labelled dialog", () => {
    render(
      <Modal open onClose={() => {}} title="CP-225" size="xl" bare>
        <div>detail</div>
      </Modal>
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-label")).toBe("CP-225");
    expect(dialog.getAttribute("aria-labelledby")).toBeNull();
    expect(screen.queryByRole("heading", { name: "CP-225" })).toBeNull();
    expect(screen.queryByRole("button", { name: /close dialog/i })).toBeNull();
    expect(screen.getByText("detail")).toBeTruthy();
  });

  it("still labels itself when the title has not arrived yet", () => {
    render(
      <Modal open onClose={() => {}} title="" size="xl" bare>
        <div>detail</div>
      </Modal>
    );
    expect(screen.getByRole("dialog").getAttribute("aria-label")).toBe("Dialog");
  });

  it("keeps the header for every other caller", () => {
    render(
      <Modal open onClose={() => {}} title="New Task">
        <div>form</div>
      </Modal>
    );
    expect(screen.getByRole("heading", { name: "New Task" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /close dialog/i })).toBeTruthy();
  });
});

// The task detail is a whole page of content; on a phone a backdrop around it
// costs height for nothing, so a bare dialog takes the screen
describe("Modal, bare on a narrow screen", () => {
  function frame() {
    render(
      <Modal open onClose={() => {}} title="CP-225" size="xl" bare>
        <div>detail</div>
      </Modal>
    );
    return screen.getByRole("dialog").className;
  }

  it("fills the viewport below sm and becomes a card from sm up", () => {
    const cls = frame();
    expect(cls).toContain("h-dvh");
    expect(cls).toContain("rounded-none");
    expect(cls).toContain("border-0");
    expect(cls).toContain("sm:h-auto");
    expect(cls).toContain("sm:max-h-[90vh]");
    expect(cls).toContain("sm:rounded-2xl");
  });

  it("lets the scrolling body take the leftover height", () => {
    render(
      <Modal open onClose={() => {}} title="CP-225" size="xl" bare>
        <div>detail</div>
      </Modal>
    );
    expect(screen.getByText("detail").parentElement!.className).toContain("flex-1");
  });

  it("leaves every other dialog docked at 90% as before", () => {
    render(
      <Modal open onClose={() => {}} title="New Task">
        <div>form</div>
      </Modal>
    );
    const cls = screen.getByRole("dialog").className;
    expect(cls).toContain("max-h-[90vh]");
    expect(cls).toContain("rounded-t-2xl");
    expect(cls).not.toContain("h-dvh");
  });
});

/**
 * BP-565. A dialog's own three ways out — the scrim, Escape, the header × — belong to Modal, so no
 * caller could gate them on its in-flight write: it disabled its buttons and the request could
 * still be abandoned by clicking beside the dialog, leaving a later failure toast with nothing on
 * screen to explain it.
 */
describe("Modal, while its caller's request is in flight", () => {
  it("refuses Escape", () => {
    const onClose = vi.fn();
    renderModal({ onClose, closeDisabled: true });
    press("Escape");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("refuses a scrim click", () => {
    const onClose = vi.fn();
    const { container } = renderModal({ onClose, closeDisabled: true });
    clickScrim(container);
    expect(onClose).not.toHaveBeenCalled();
  });

  // Dimmed and announced rather than inert: a × that swallows clicks in silence reads as a broken
  // dialog, which is what the Cancel button beside it already avoids by dimming. `aria-disabled`
  // rather than `disabled` so it keeps its place in the tab order — in a confirm dialog mid-delete
  // it is the only control left that has one.
  it("announces the header button as unavailable, dims it, and keeps it focusable", () => {
    const onClose = vi.fn();
    renderModal({ onClose, closeDisabled: true });
    const close = screen.getByRole("button", { name: "Close dialog" }) as HTMLButtonElement;
    expect(close.getAttribute("aria-disabled")).toBe("true");
    expect(close.disabled).toBe(false);
    expect(close.className).toContain("aria-disabled:opacity-50");
    act(() => close.click());
    expect(onClose).not.toHaveBeenCalled();
  });

  // The only feedback a phone gets: no Escape key, and the dimmed × is off to the side of a sheet
  // whose scrim is the gesture people reach for.
  it("moves the dialog when a refused close is the one thing that happened", () => {
    const animate = vi.fn();
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");
    Object.defineProperty(HTMLElement.prototype, "animate", { value: animate, configurable: true });
    const { container } = renderModal({ closeDisabled: true });

    press("Escape");
    clickScrim(container);
    expect(animate).toHaveBeenCalledTimes(2);
    expect(animate.mock.calls[0][0]).toEqual([
      { transform: "scale(1)" },
      { transform: "scale(1.015)" },
      { transform: "scale(1)" },
    ]);

    if (original) Object.defineProperty(HTMLElement.prototype, "animate", original);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>).animate;
  });

  it("stays still for a reader who asked for less motion", () => {
    const animate = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "animate", { value: animate, configurable: true });
    const matchMedia = vi.fn(() => ({ matches: true }));
    Object.defineProperty(window, "matchMedia", { value: matchMedia, configurable: true });

    renderModal({ closeDisabled: true });
    press("Escape");

    expect(animate).not.toHaveBeenCalled();
    expect(matchMedia).toHaveBeenCalledWith("(prefers-reduced-motion: reduce)");
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).animate;
    delete (window as unknown as Record<string, unknown>).matchMedia;
  });

  it("marks the dialog busy while it refuses", () => {
    renderModal({ closeDisabled: true });
    expect(screen.getByRole("dialog").getAttribute("aria-busy")).toBe("true");
  });

  // The gap the disabled × would have opened: with Cancel and Confirm disabled too, a dialog whose
  // × had left the tab order would have no tab stop at all, and focus would sit on the container,
  // which draws no ring.
  it("still offers a tab stop while every button the caller owns is disabled", () => {
    render(
      <Modal open onClose={() => {}} title="Delete Task" closeDisabled>
        <button disabled>Cancel</button>
        <button disabled>Delete</button>
      </Modal>
    );
    const stops = tabbablesWithin(screen.getByRole("dialog"));
    expect(stops.map((el) => el.getAttribute("aria-label"))).toEqual(["Close dialog"]);
  });

  // The refusal lasts exactly as long as the request: a dialog that could not be dismissed
  // afterwards would be a worse bug than the one this fixes.
  it("takes all three back the moment the request lands", () => {
    const onClose = vi.fn();
    const { container, rerender } = render(
      <Modal open onClose={onClose} title="Edit Sprint" closeDisabled>
        <button>Save</button>
      </Modal>
    );
    rerender(
      <Modal open onClose={onClose} title="Edit Sprint" closeDisabled={false}>
        <button>Save</button>
      </Modal>
    );

    press("Escape");
    clickScrim(container);
    act(() => screen.getByRole("button", { name: "Close dialog" }).click());
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("leaves a dialog that passes nothing exactly as it was", () => {
    const onClose = vi.fn();
    const { container } = renderModal({ onClose });
    press("Escape");
    clickScrim(container);
    act(() => screen.getByRole("button", { name: "Close dialog" }).click());
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});

/**
 * BP-567. `⌘K` replaces the top layer by asking it to close, and reads the answer to decide
 * whether to open at all — so what this dialog *reports* is the seam, not only what it does on
 * screen. A refusal that closes nothing but says "yes" gets the dialog replaced out from under
 * its own request.
 */
describe("what the dialog tells the layer registry", () => {
  it("agrees to close, and does", () => {
    const onClose = vi.fn();
    renderModal({ onClose });

    expect(closeOpenLayers(), "agreement, whatever it hands back").not.toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("refuses while a write of its own is in flight, and stays", () => {
    const onClose = vi.fn();
    renderModal({ onClose, closeDisabled: true });

    expect(closeOpenLayers()).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  });
});
