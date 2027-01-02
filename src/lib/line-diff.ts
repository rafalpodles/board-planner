export interface DiffLine {
  kind: "same" | "added" | "removed";
  text: string;
}

// 16 MB of table. Two texts past it that share no start or end are shown as one taken away and one added.
const MAX_CELLS = 4_000_000;

const as = (kind: DiffLine["kind"]) => (text: string): DiffLine => ({ kind, text });

function between(before: readonly string[], after: readonly string[]): DiffLine[] {
  const width = after.length + 1;
  if (before.length === 0 || after.length === 0 || (before.length + 1) * width > MAX_CELLS) {
    return [...before.map(as("removed")), ...after.map(as("added"))];
  }
  // longest[i, j]: how many lines the texts from i and from j on have in common, in order
  const longest = new Uint32Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      longest[i * width + j] =
        before[i] === after[j] ? longest[(i + 1) * width + j + 1] + 1 : Math.max(longest[(i + 1) * width + j], longest[i * width + j + 1]);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      lines.push(as("same")(before[i++]));
      j++;
    } else if (longest[(i + 1) * width + j] >= longest[i * width + j + 1]) lines.push(as("removed")(before[i++]));
    else lines.push(as("added")(after[j++]));
  }
  return [...lines, ...before.slice(i).map(as("removed")), ...after.slice(j).map(as("added"))];
}

const LINE_END = /\r\n?|\n/g;

/** Every line of both texts, in order, and which of them has it. How a line ends is left to `lineEndsChanged`. */
export function lineDiff(...texts: [before: string, after: string]): DiffLine[] {
  const [before, after] = texts.map((text) => text.replace(LINE_END, "\n"));
  // The newline that ends a text begins no line of its own, unless only one of the two has it
  const ended = [before, after].every((text) => text === "" || text.endsWith("\n"));
  const linesOf = (text: string) => (text === "" ? [] : (ended ? text.slice(0, -1) : text).split("\n"));
  const old = linesOf(before);
  const now = linesOf(after);
  let start = 0;
  while (start < old.length && old[start] === now[start]) start++;
  let end = 0;
  while (end < old.length - start && end < now.length - start && old[old.length - 1 - end] === now[now.length - 1 - end]) end++;
  return [
    ...old.slice(0, start).map(as("same")),
    ...between(old.slice(start, old.length - end), now.slice(start, now.length - end)),
    ...old.slice(old.length - end).map(as("same")),
  ];
}

/** The lines of the new text that both have and that end in another way, which no line of the difference shows */
export function lineEndsChanged(before: string, after: string, lines: readonly DiffLine[]): number[] {
  const [old, now] = [before, after].map((text) => text.match(LINE_END) ?? []);
  let [i, j] = [0, 0];
  return lines.flatMap(({ kind }) => {
    const [from, to] = [kind === "added" ? undefined : old[i++], kind === "removed" ? undefined : now[j++]];
    return from !== undefined && to !== undefined && from !== to ? [j] : [];
  });
}

const RANGES_NAMED = 10;

/** `1-4, 7` for rising numbers, the first ten of its parts */
export function asRanges(numbers: readonly number[]): string {
  const ranges: [from: number, to: number][] = [];
  for (const number of numbers) {
    const last = ranges.at(-1);
    if (last?.[1] === number - 1) last[1] = number;
    else ranges.push([number, number]);
  }
  const named = ranges.slice(0, RANGES_NAMED).map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`));
  return [...named, ...(ranges.length > RANGES_NAMED ? ["and more"] : [])].join(", ");
}

export type DiffPart = DiffLine | { kind: "gap"; lines: number };

/** The changed lines with a few around each; what lies between is only counted */
export function aroundChanges(lines: readonly DiffLine[], around = 3): DiffPart[] {
  const shown = new Uint8Array(lines.length);
  lines.forEach(({ kind }, at) => {
    if (kind !== "same") shown.fill(1, Math.max(0, at - around), at + around + 1);
  });
  const parts: DiffPart[] = [];
  lines.forEach((line, at) => {
    const last = parts.at(-1);
    if (shown[at]) parts.push(line);
    else if (last?.kind === "gap") last.lines++;
    else parts.push({ kind: "gap", lines: 1 });
  });
  return parts;
}
