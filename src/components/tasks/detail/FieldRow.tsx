"use client";

import type { ReactNode } from "react";
import { Popover } from "@/components/ui/Popover";
import { Combobox, ComboboxOption } from "@/components/ui/Combobox";

function rowClass(touch: boolean, align: "center" | "start") {
  return `flex w-full gap-2.5 rounded-lg px-2.5 text-left ${
    touch ? "min-h-[44px] py-2.5" : "py-1.5"
  } ${align === "center" ? "items-center" : "items-start"}`;
}

function RowBody({
  label,
  align,
  anchor,
  children,
}: {
  label: string;
  align: "center" | "start";
  /** Marks the value column so a picker's panel opens under it, not under the label */
  anchor?: boolean;
  children: ReactNode;
}) {
  return (
    <>
      <span
        className={`w-[86px] shrink-0 text-xs text-text-muted ${align === "start" ? "pt-0.5" : ""}`}
      >
        {label}
      </span>
      <span
        data-combobox-anchor={anchor ? "" : undefined}
        className="min-w-0 flex-1 text-sm"
      >
        {children}
      </span>
    </>
  );
}

interface FieldRowProps {
  label: string;
  children: ReactNode;
  onClick?: () => void;
  /** Sheet sizing: the repo's 44px tap target */
  touch?: boolean;
  align?: "center" | "start";
  /** Set when the row opens a popup, so the row announces itself as one */
  expanded?: boolean;
}

export function FieldRow({
  label,
  children,
  onClick,
  touch = false,
  align = "center",
  expanded,
}: FieldRowProps) {
  const shared = rowClass(touch, align);
  const body = (
    <RowBody label={label} align={align}>
      {children}
    </RowBody>
  );

  if (!onClick) {
    return <div className={`${shared} -mx-2.5`}>{body}</div>;
  }

  return (
    <button
      type="button"
      onClick={onClick}
      aria-haspopup={expanded === undefined ? undefined : "dialog"}
      aria-expanded={expanded}
      className={`focus-ring -mx-2.5 cursor-pointer transition-colors hover:bg-bg-hover ${shared}`}
    >
      {body}
    </button>
  );
}

/** Value shown when a field holds nothing yet */
export function EmptyValue({ children }: { children: ReactNode }) {
  return <span className="text-text-muted">{children}</span>;
}

interface PickerRowProps {
  label: string;
  value: ReactNode;
  panel: (close: () => void) => ReactNode;
  touch?: boolean;
  align?: "center" | "start";
  width?: string;
}

export function PickerRow({
  label,
  value,
  panel,
  touch = false,
  align = "center",
  width,
}: PickerRowProps) {
  return (
    <Popover
      label={label}
      width={width}
      trigger={({ toggle, open }) => (
        <FieldRow
          label={label}
          onClick={toggle}
          touch={touch}
          align={align}
          expanded={open}
        >
          {value}
        </FieldRow>
      )}
    >
      {({ close }) => panel(close)}
    </Popover>
  );
}

interface ComboboxRowSharedProps {
  label: string;
  options: ComboboxOption[];
  touch?: boolean;
  align?: "center" | "start";
  /** Offered above the options; picking it clears the field */
  emptyOption?: string;
}

interface ComboboxRowSingleProps extends ComboboxRowSharedProps {
  multiple?: false;
  value: string;
  onChange: (value: string) => void;
  children: (selected: ComboboxOption | undefined) => ReactNode;
}

interface ComboboxRowMultiProps extends ComboboxRowSharedProps {
  multiple: true;
  value: string[];
  onChange: (value: string[]) => void;
  children: (selected: ComboboxOption[]) => ReactNode;
}

/**
 * A rail row whose value comes from a fixed set. The same picker the board's list view
 * uses — one implementation, so a tick, a colour dot and the search box behave the same
 * wherever a value is chosen.
 */
export function ComboboxRow(props: ComboboxRowSingleProps | ComboboxRowMultiProps) {
  const { label, options, touch = false, align = "center", emptyOption } = props;
  const trigger = `-mx-2.5 cursor-pointer transition-colors hover:bg-bg-hover ${rowClass(
    touch,
    align,
  )}`;

  if (props.multiple) {
    return (
      <Combobox
        multiple
        value={props.value}
        options={options}
        onChange={props.onChange}
        label={label}
        emptyOption={emptyOption}
        triggerClassName={trigger}
      >
        {(selected) => (
          <RowBody label={label} align={align} anchor>
            {props.children(selected)}
          </RowBody>
        )}
      </Combobox>
    );
  }

  return (
    <Combobox
      value={props.value}
      options={options}
      onChange={props.onChange}
      label={label}
      emptyOption={emptyOption}
      triggerClassName={trigger}
    >
      {(selected) => (
        <RowBody label={label} align={align} anchor>
          {props.children(selected)}
        </RowBody>
      )}
    </Combobox>
  );
}

interface OptionItemProps {
  onClick: () => void;
  selected?: boolean;
  /** Destructive action — coloured apart from the choices around it */
  danger?: boolean;
  children: ReactNode;
}

export function OptionItem({
  onClick,
  selected = false,
  danger = false,
  children,
}: OptionItemProps) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      onClick={onClick}
      className={`focus-ring flex min-h-11 w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm sm:min-h-0
        transition-colors ${
          danger
            ? "text-danger hover:bg-danger/10"
            : `hover:bg-bg-hover ${selected ? "text-text" : "text-text-muted"}`
        }`}
    >
      {children}
    </button>
  );
}

export function OptionList({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <div role="listbox" aria-label={label}>
      {children}
    </div>
  );
}
