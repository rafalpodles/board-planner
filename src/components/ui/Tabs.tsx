"use client";

import { useRef, type KeyboardEvent, type ReactNode } from "react";

export interface TabItem<T extends string> {
  id: T;
  label: string;
  count?: number | null;
}

interface TabsProps<T extends string> {
  tabs: TabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  label: string;
  /** Tab `${idBase}-tab-${id}`, panel `${idBase}-${id}` */
  idBase: string;
  className?: string;
}

export function tabId(idBase: string, id: string) {
  return `${idBase}-tab-${id}`;
}

export function panelId(idBase: string, id: string) {
  return `${idBase}-${id}`;
}

export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
  idBase,
  className = "",
}: TabsProps<T>) {
  const refs = useRef(new Map<T, HTMLButtonElement>());

  function onKeyDown(e: KeyboardEvent<HTMLButtonElement>) {
    const order = tabs.map((t) => t.id);
    const i = order.indexOf(value);
    let next: T | undefined;
    if (e.key === "ArrowRight") next = order[(i + 1) % order.length];
    else if (e.key === "ArrowLeft") next = order[(i - 1 + order.length) % order.length];
    else if (e.key === "Home") next = order[0];
    else if (e.key === "End") next = order[order.length - 1];
    if (next === undefined) return;
    e.preventDefault();
    onChange(next);
    refs.current.get(next)?.focus();
  }

  return (
    <div
      role="tablist"
      aria-label={label}
      className={`flex gap-6 border-b border-border ${className}`}
    >
      {tabs.map((t) => {
        const selected = t.id === value;
        return (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={tabId(idBase, t.id)}
            ref={(el) => {
              if (el) refs.current.set(t.id, el);
              else refs.current.delete(t.id);
            }}
            aria-selected={selected}
            aria-controls={panelId(idBase, t.id)}
            tabIndex={selected ? 0 : -1}
            onKeyDown={onKeyDown}
            onClick={() => onChange(t.id)}
            className={`focus-ring -mb-px inline-flex min-h-11 shrink-0 items-end border-b-2 px-0.5 pb-2.5 text-body transition-colors sm:min-h-0 ${
              selected
                ? "border-primary font-semibold text-text"
                : "border-transparent text-text-muted hover:border-border hover:text-text"
            }`}
          >
            {t.label}
            {t.count != null && (
              <span className="ml-1.5 font-normal text-text-muted">{t.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function TabPanel({
  idBase,
  id,
  selected,
  children,
}: {
  idBase: string;
  id: string;
  selected: boolean;
  children: ReactNode;
}) {
  return (
    <div
      role="tabpanel"
      id={panelId(idBase, id)}
      aria-labelledby={tabId(idBase, id)}
      hidden={!selected}
    >
      {children}
    </div>
  );
}
