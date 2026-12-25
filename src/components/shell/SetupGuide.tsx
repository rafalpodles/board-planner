"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/Button";
import { ArrowLeft } from "lucide-react";
import type { ApiSetupGuide, ApiSetupGuideStep, SetupGuideGroupId } from "@/types";
import { GROUP_TITLES, STEP_COPY } from "./setup-guide-copy";

function progress(guide: ApiSetupGuide) {
  const total = guide.steps.length;
  const done = guide.steps.filter((s) => s.done).length;
  const next = guide.steps.find((s) => !s.done) ?? null;
  return { total, done, next };
}

function Ring({ done, total, size }: { done: number; total: number; size: number }) {
  const radius = size / 2 - 4;
  const circumference = 2 * Math.PI * radius;
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }} aria-hidden="true">
      <svg width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" strokeWidth={3.5} className="stroke-border" />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          strokeWidth={3.5}
          strokeLinecap="round"
          className="stroke-primary transition-[stroke-dashoffset]"
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - done / total)}
        />
      </svg>
      <span className="absolute inset-0 flex items-center justify-center text-caption font-semibold">{done}</span>
    </span>
  );
}

export function SetupGuideCard({
  guide,
  compact,
  onOpen,
  focusOnMount = false,
}: {
  guide: ApiSetupGuide;
  compact: boolean;
  onOpen: () => void;
  /** Coming back from the panel, whose Back button this card has just replaced */
  focusOnMount?: boolean;
}) {
  const { done, total, next } = progress(guide);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (focusOnMount) button.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const label = `Setup Guide, ${done} of ${total} done${next ? `. Next: ${STEP_COPY[next.id].title}` : ""}`;
  if (compact) {
    return (
      <button
        ref={button}
        type="button"
        onClick={onOpen}
        title={label}
        aria-label={label}
        data-testid="setup-guide-card"
        className="focus-ring mx-auto mb-2 flex rounded-full"
      >
        <Ring done={done} total={total} size={34} />
      </button>
    );
  }
  return (
    <button
      ref={button}
      type="button"
      onClick={onOpen}
      data-testid="setup-guide-card"
      className="focus-ring mx-2.5 mb-2 block rounded-lg p-3 text-left transition-colors hover:bg-bg-hover"
    >
      <span className="flex items-center gap-2.5">
        <Ring done={done} total={total} size={38} />
        <span className="min-w-0">
          <span className="block text-dense font-medium">Setup Guide</span>
          <span className="block text-xs text-text-muted" data-testid="setup-guide-count">
            {done} of {total} done
          </span>
        </span>
      </span>
      {next && (
        <span className="mt-2 block truncate border-t border-border pt-2 text-xs">
          <span className="text-text-muted">Next </span>
          <span className="font-medium">{STEP_COPY[next.id].title}</span>
        </span>
      )}
    </button>
  );
}

function StepAction({ step, projectRef }: { step: ApiSetupGuideStep; projectRef: string }) {
  const copy = STEP_COPY[step.id];
  const className =
    "focus-ring inline-flex min-h-[44px] items-center rounded-md bg-primary-solid px-2.5 text-xs font-semibold text-white hover:bg-primary-solid-hover md:min-h-0 md:py-1";
  if (step.locked) {
    return <p className="mt-1 text-xs text-text-muted">An instance admin has locked agent runs off for this board.</p>;
  }
  return copy.external ? (
    <a href={copy.href(projectRef)} target="_blank" rel="noopener noreferrer" className={className}>
      {copy.action}
    </a>
  ) : (
    <Link href={copy.href(projectRef)} className={className}>
      {copy.action}
    </Link>
  );
}

export function SetupGuidePanel({
  guide,
  projectRef,
  onClose,
  onHide,
  focusOnMount = false,
}: {
  guide: ApiSetupGuide;
  projectRef: string;
  onClose: () => void;
  onHide: () => void;
  /** Only when the person has just opened it: a panel that comes back after a failed read keeps their place */
  focusOnMount?: boolean;
}) {
  const { done, total, next } = progress(guide);
  const groups = [...new Set(guide.steps.map((s) => s.group))] as SetupGuideGroupId[];
  const [open, setOpen] = useState<SetupGuideGroupId | null>(next?.group ?? groups[0] ?? null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const left = total - done;
  // The button that opened this is gone, so focus is put where the reader's attention now is
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusOnMount) heading.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="flex flex-1 flex-col gap-1 overflow-y-auto px-2.5 pb-3 [&>*]:shrink-0" data-testid="setup-guide-panel">
      <Button
        type="button"
        variant="linkMuted"
        size="sm"
        onClick={onClose}
        data-testid="setup-guide-close"
        className="mx-1 min-h-11 gap-1 self-start md:min-h-0"
      >
        <ArrowLeft aria-hidden className="h-3.5 w-3.5" />
        Back to Projects
      </Button>
      <div className="flex items-center gap-3 px-1 pb-2">
        <Ring done={done} total={total} size={44} />
        <div>
          <h2 ref={heading} tabIndex={-1} className="text-title-sm">
            Setup Guide
          </h2>
          <p className="text-xs text-text-muted">{left === 1 ? "1 step left" : `${left} steps left`}</p>
        </div>
      </div>

      {next && (
        <div className="mb-1 rounded-lg bg-primary/10 p-3" data-testid="setup-guide-next">
          <p className="text-caption text-primary-on-tint">Do This Next</p>
          <p className="my-0.5 text-dense font-medium text-primary-on-tint">{STEP_COPY[next.id].title}</p>
          <p className="mb-2 text-xs text-primary-on-tint">{STEP_COPY[next.id].why}</p>
          <StepAction step={next} projectRef={projectRef} />
        </div>
      )}

      {groups.map((group) => {
        const steps = guide.steps.filter((s) => s.group === group);
        const isOpen = open === group;
        return (
          <div key={group} className="border-t border-border py-0.5" data-testid="setup-guide-group" data-group={group}>
            <button
              type="button"
              aria-expanded={isOpen}
              onClick={() => setOpen(isOpen ? null : group)}
              className="focus-ring flex min-h-[44px] w-full items-center gap-2 rounded-md px-1.5 text-left hover:bg-bg-hover md:min-h-0 md:py-2"
            >
              <span className="text-dense font-medium">{GROUP_TITLES[group]}</span>
              <span className="ml-auto text-caption text-text-muted">
                {steps.filter((s) => s.done).length}/{steps.length}
              </span>
              <span aria-hidden="true" className="text-text-muted">
                {isOpen ? "▴" : "▾"}
              </span>
            </button>
            {isOpen && (
              <ul>
                {steps.map((step) => {
                  const copy = STEP_COPY[step.id];
                  const isExpanded = expanded === step.id && !step.done;
                  return (
                    <li key={step.id} data-testid="setup-guide-step" data-step={step.id} data-done={step.done}>
                      <button
                        type="button"
                        onClick={() => setExpanded(isExpanded ? null : step.id)}
                        aria-expanded={step.done ? undefined : isExpanded}
                        className="focus-ring flex min-h-[44px] w-full items-start gap-2 rounded-md py-1.5 pl-2.5 pr-1.5 text-left hover:bg-bg-hover md:min-h-0"
                      >
                        <span
                          aria-hidden="true"
                          className={`mt-px flex h-4 w-4 shrink-0 items-center justify-center rounded-full text-[10px] ${
                            step.done ? "bg-success/15 text-success" : "border border-border"
                          }`}
                        >
                          {step.done ? "✓" : ""}
                        </span>
                        <span className={`text-dense ${step.done ? "text-text-muted line-through" : ""}`}>
                          {copy.title}
                          <span className="sr-only">{step.done ? " (done)" : " (to do)"}</span>
                        </span>
                      </button>
                      {isExpanded && (
                        <div className="pb-2 pl-9 pr-2">
                          <p className="mb-1.5 text-xs text-text-muted">{copy.why}</p>
                          <StepAction step={step} projectRef={projectRef} />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })}

      <p className="px-1.5 pt-2 text-caption leading-snug text-text-muted">
        Steps tick themselves when you do them.{" "}
        <Button
          type="button"
          variant="link"
          size="sm"
          onClick={onHide}
          data-testid="setup-guide-hide"
          className="min-h-11 underline md:min-h-0"
        >
          Hide Guide
        </Button>
      </p>
    </div>
  );
}
