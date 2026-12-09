"use client";

import { roleOptions } from "@/lib/permissions";
import { useEffect, useId, useRef, useState } from "react";
import { useApi } from "@/hooks/use-api";
import type { GrantRelation } from "@/types";
import type { Person } from "./wizard-model";

const MIN_QUERY = 2;
const MAX_RESULTS = 10;
const DEBOUNCE_MS = 200;

interface PeoplePickerProps {
  chosen: { person: Person; relation: GrantRelation }[];
  you: string;
  onAdd: (person: Person) => void;
  onRelation: (personId: string, relation: GrantRelation) => void;
  onRemove: (personId: string) => void;
}

const nameOf = (p: Person) => p.fullName || p.username;

/**
 * The settings card's search, for a board with no id yet. A list of every account does not survive
 * a thousand people, so nothing is shown until two letters are typed, and ten at most come back.
 */
export function PeoplePicker({ chosen, you, onAdd, onRelation, onRemove }: PeoplePickerProps) {
  const api = useApi();
  const listId = useId();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Person[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [searching, setSearching] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [active, setActive] = useState(-1);
  const [announcement, setAnnouncement] = useState("");
  const asked = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  const listbox = useRef<HTMLDivElement>(null);

  const trimmed = query.trim();
  const longEnough = trimmed.length >= MIN_QUERY;

  useEffect(() => {
    if (!longEnough) return;
    const ticket = ++asked.current;
    setSearching(true);
    const timer = setTimeout(async () => {
      try {
        const found = (await api.get(
          `/api/projects/setup/people?q=${encodeURIComponent(trimmed)}`
        )) as Person[];
        if (ticket !== asked.current) return;
        setResults(found);
        setFailed(false);
        setActive(-1);
      } catch {
        if (ticket !== asked.current) return;
        setResults(null);
        setFailed(true);
      } finally {
        if (ticket === asked.current) setSearching(false);
      }
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [trimmed, longEnough, api]);

  const chosenIds = new Set(chosen.map((c) => c.person._id));
  const offered = longEnough && results ? results.filter((p) => !chosenIds.has(p._id)) : [];
  const message = !longEnough
    ? ""
    : failed
      ? "Could not search. Try typing again."
      : searching && !results
        ? "Searching…"
        : results && offered.length === 0
          ? results.length > 0
            ? "Already on the list"
            : "No matches"
          : results && results.length >= MAX_RESULTS
            ? `Showing the first ${MAX_RESULTS}. Keep typing to narrow the list.`
            : "";
  const open = longEnough && !dismissed && (offered.length > 0 || message !== "");

  // Tapping outside closes it; there is no Escape on a phone
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!wrapper.current?.contains(e.target as Node)) setDismissed(true);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  // Opens with room under it: the bar is pinned below and would otherwise sit on the options
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open && offered.length > 0 && !wasOpen.current) {
      const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      wrapper.current?.scrollIntoView({ block: "start", behavior: calm ? "auto" : "smooth" });
    }
    wasOpen.current = open && offered.length > 0;
  }, [open, offered.length]);

  useEffect(() => {
    if (active < 0) return;
    listbox.current?.querySelector(`#${CSS.escape(`${listId}-opt-${active}`)}`)?.scrollIntoView({ block: "nearest" });
  }, [active, listId]);

  function pick(person: Person) {
    onAdd(person);
    setAnnouncement(`${nameOf(person)} added as a member`);
    setQuery("");
    setResults(null);
    setDismissed(false);
    asked.current++;
    input.current?.focus();
  }

  function remove(person: Person) {
    onRemove(person._id);
    setAnnouncement(`${nameOf(person)} removed`);
    input.current?.focus();
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown" && offered.length > 0) {
      e.preventDefault();
      setDismissed(false);
      setActive((a) => Math.min(a + 1, offered.length - 1));
    } else if (e.key === "ArrowUp" && offered.length > 0) {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter" && query) {
      // Never the form's: Enter in a search is not "Next"
      e.preventDefault();
      if (active >= 0 && offered[active]) pick(offered[active]);
    } else if (e.key === "Escape" && query) {
      e.preventDefault();
      if (open) {
        setDismissed(true);
        setActive(-1);
      } else {
        setQuery("");
        setResults(null);
      }
    }
  }

  const rowClass =
    "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-lg border border-border bg-bg-input/30 px-2 py-1.5 sm:grid-cols-[minmax(0,1fr)_130px_44px]";

  return (
    <div>
      <label htmlFor={`${listId}-search`} className="mb-1 block text-sm font-medium text-text-muted">
        Who can use this board
      </label>
      <div
        ref={wrapper}
        className="relative"
        onBlur={(e) => {
          if (!wrapper.current?.contains(e.relatedTarget as Node | null)) setDismissed(true);
        }}
      >
        <input
          ref={input}
          id={`${listId}-search`}
          type="text"
          role="combobox"
          aria-expanded={open && offered.length > 0}
          aria-controls={offered.length > 0 ? `${listId}-list` : undefined}
          aria-activedescendant={active >= 0 ? `${listId}-opt-${active}` : undefined}
          aria-autocomplete="list"
          aria-describedby={`${listId}-hint`}
          autoComplete="off"
          value={query}
          placeholder="Add a person by username or name…"
          onChange={(e) => {
            setQuery(e.target.value);
            setDismissed(false);
            // What was said about an add or a removal is spent; the next thing said is the search's
            setAnnouncement("");
          }}
          onFocus={() => setDismissed(false)}
          onKeyDown={onKeyDown}
          className="focus-ring min-h-[44px] w-full rounded-lg border border-border bg-bg-input px-3 py-2 text-text placeholder:text-text-muted"
        />
        {open && (
          <div
            // Safari gives a pressed button no focus, so the input's blur would close the list
            // before the click that picks from it
            onMouseDown={(e) => e.preventDefault()}
            className="absolute z-10 mt-1 w-full overflow-hidden rounded-lg border border-border bg-bg-card shadow-lg"
          >
            {offered.length > 0 && (
              <div
                ref={listbox}
                id={`${listId}-list`}
                role="listbox"
                aria-label="People"
                className="max-h-48 overflow-y-auto sm:max-h-60"
              >
                {offered.map((p, i) => (
                  <button
                    key={p._id}
                    id={`${listId}-opt-${i}`}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={i === active}
                    onClick={() => pick(p)}
                    className={`flex min-h-11 w-full items-baseline justify-between gap-3 px-3 py-2 text-left text-sm hover:bg-bg-hover ${
                      i === active ? "bg-primary/15 ring-1 ring-inset ring-primary" : ""
                    }`}
                  >
                    <span className="min-w-0 break-words">{nameOf(p)}</span>
                    {p.fullName && (
                      <small className="min-w-0 break-all font-mono text-xs text-text-muted">{p.username}</small>
                    )}
                  </button>
                ))}
              </div>
            )}
            {message !== "" && (
              <p
                aria-hidden="true"
                className={`px-3 py-2 text-sm ${failed ? "text-danger" : "text-text-muted"} ${
                  offered.length > 0 ? "border-t border-border text-xs" : ""
                }`}
              >
                {message}
              </p>
            )}
          </div>
        )}
      </div>
      <p id={`${listId}-hint`} className="mt-1 text-xs text-text-muted">
        Owners can change everything on the board. Members work on tasks and sprints. Instance admins
        always have full access.
      </p>
      <p role="status" aria-live="polite" className="sr-only">
        {announcement || (open ? message : "")}
      </p>

      <ul className="mt-3 space-y-2">
        <li className={rowClass}>
          <span className="min-w-0 break-words text-sm">
            <b className="font-semibold">{you}</b> <small className="text-xs text-text-muted">you</small>
          </span>
          <span className="px-2.5 text-[13px] text-text-muted sm:col-span-2">Owner</span>
        </li>
        {chosen.map(({ person, relation }) => (
          <li key={person._id} className={rowClass}>
            <span className="min-w-0 break-words text-sm">
              <b className="font-semibold">{nameOf(person)}</b>{" "}
              {person.fullName && <small className="text-xs text-text-muted">{person.username}</small>}
            </span>
            <button
              type="button"
              onClick={() => remove(person)}
              aria-label={`Remove ${person.username}`}
              className="focus-ring h-11 w-11 rounded-lg text-text-muted hover:bg-bg-hover hover:text-text sm:order-3 sm:h-10 sm:w-10"
            >
              ✕
            </button>
            <select
              value={relation}
              aria-label={`Access for ${person.username}`}
              onChange={(e) => onRelation(person._id, e.target.value as GrantRelation)}
              className="focus-ring col-span-2 min-h-11 w-full rounded-lg border border-border bg-bg-input px-2 py-1.5 text-sm text-text sm:order-2 sm:col-span-1 sm:min-h-10"
            >
              {roleOptions().map((role) => (
                <option key={role.value} value={role.value}>
                  {role.label}
                </option>
              ))}
            </select>
          </li>
        ))}
      </ul>
    </div>
  );
}
