"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { caretCoordinates, type CaretPoint } from "@/lib/caret";

export interface Suggestion {
  id: string;
  /** What replaces the trigger and everything typed after it. */
  insert: string;
  label: string;
  /** Shown beside the label — a full name, a task title. */
  hint?: string;
}

export interface Trigger {
  name: string;
  /**
   * Matched against the text before the caret and therefore anchored with `$`. Group 1 is the
   * query. The whole match is what the insertion replaces, so a trigger may be more than one
   * character — `BP-` as readily as `@`.
   */
  pattern: RegExp;
  suggest: (query: string) => Suggestion[] | Promise<Suggestion[]>;
}

interface Open {
  trigger: string;
  /** Where the match begins, so insertion never has to search backwards for the trigger. */
  start: number;
  caret: number;
}

const MAX_SUGGESTIONS = 10;
const CLOSE_AFTER_BLUR_MS = 150;

/**
 * The autocomplete that used to live inside Comments, as five pieces of state and a lastIndexOf.
 *
 * Generalised on the way out so one mechanism serves both triggers: `@` for people and a project
 * key for tasks. The trigger's own match decides what gets replaced, rather than searching back for
 * a character — with a multi-character trigger, `lastIndexOf` finds the wrong thing as soon as the
 * text contains a second hyphen.
 */
export function useTriggerAutocomplete(
  triggers: Trigger[],
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  onChange: (value: string) => void
) {
  const [open, setOpen] = useState<Open | null>(null);
  const [items, setItems] = useState<Suggestion[]>([]);
  const [index, setIndex] = useState(0);
  // Measured when the trigger fires, not on every render: the list stays where the caret was when
  // it opened, which is where the person is looking
  const [at, setAt] = useState<CaretPoint | null>(null);
  const selection = useRef({ items, index });
  selection.current = { items, index };
  // Answers can arrive out of order once a trigger asks the server; only the newest may land
  const request = useRef(0);
  // What the last detection was looking at, so a trigger whose data arrives later can be asked
  // again. The people list is fetched on mount: type an `@` before it lands and the list came back
  // empty with nothing to make it look again.
  const last = useRef<{ value: string; caret: number } | null>(null);

  const reset = useCallback(() => {
    setOpen(null);
    setItems([]);
    setIndex(0);
    setAt(null);
    request.current++;
  }, []);

  // A list somebody dismissed, picked from or left stays shut when the triggers are rebuilt
  const close = useCallback(() => {
    last.current = null;
    reset();
  }, [reset]);

  const closing = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(closing.current), []);

  const closeAfterBlur = useCallback(() => {
    clearTimeout(closing.current);
    closing.current = setTimeout(close, CLOSE_AFTER_BLUR_MS);
  }, [close]);

  const detect = useCallback(
    (value: string, caret: number, keepSelection = false) => {
      last.current = { value, caret };
      const before = value.slice(0, caret);

      for (const trigger of triggers) {
        const match = before.match(trigger.pattern);
        if (!match) continue;

        const ticket = ++request.current;
        setOpen({ trigger: trigger.name, start: caret - match[0].length, caret });
        if (!keepSelection) setIndex(0);
        if (textareaRef.current) setAt(caretCoordinates(textareaRef.current));

        Promise.resolve(trigger.suggest(match[1] ?? ""))
          .then((found) => {
            if (request.current !== ticket) return;
            const shown = found.slice(0, MAX_SUGGESTIONS);
            if (keepSelection) {
              const selected = selection.current.items[selection.current.index]?.id;
              setIndex(Math.max(shown.findIndex((item) => item.id === selected), 0));
            }
            setItems(shown);
          })
          .catch(() => {
            if (request.current === ticket) setItems([]);
          });
        return;
      }

      reset();
    },
    [triggers, reset, textareaRef]
  );

  // Triggers change identity when their data does — the people list arriving, the board key
  // resolving. Anything already typed is re-offered against it.
  useEffect(() => {
    if (last.current) detect(last.current.value, last.current.caret, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [triggers]);

  const caretAfterPick = useRef<number | null>(null);
  useLayoutEffect(() => {
    const caret = caretAfterPick.current;
    const textarea = textareaRef.current;
    if (caret === null || !textarea) return;
    caretAfterPick.current = null;
    textarea.focus();
    textarea.setSelectionRange(caret, caret);
  });

  const choose = useCallback(
    (suggestion: Suggestion) => {
      const textarea = textareaRef.current;
      if (!open || !textarea) return;

      const value = textarea.value;
      const next = value.slice(0, open.start) + suggestion.insert + " " + value.slice(open.caret);
      caretAfterPick.current = open.start + suggestion.insert.length + 1;
      onChange(next);
      close();
    },
    [open, textareaRef, onChange, close]
  );

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      // Only while the list is showing something. Enter sends a comment in some composers, and
      // swallowing it whenever a trigger happened to match would take that away.
      if (!open || items.length === 0) return;

      if (event.key === "ArrowDown") {
        event.preventDefault();
        setIndex((i) => Math.min(i + 1, items.length - 1));
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        setIndex((i) => Math.max(i - 1, 0));
      } else if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
        event.preventDefault();
        choose(items[index]);
      } else if (event.key === "Escape") {
        event.preventDefault();
        close();
      }
    },
    [open, items, index, choose, close]
  );

  return {
    /** Null unless a trigger matched; carries which one, so a caller can style per trigger. */
    trigger: open?.trigger ?? null,
    at,
    items,
    index,
    setIndex,
    detect,
    choose,
    close,
    closeAfterBlur,
    onKeyDown,
  };
}
