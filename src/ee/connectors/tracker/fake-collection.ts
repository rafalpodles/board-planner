// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import { Types } from "mongoose";

export type Row = Record<string, unknown> & { _id: Types.ObjectId };
type Filter = Record<string, unknown>;

const at = (row: unknown, path: string): unknown => path.split(".").reduce<unknown>((value, key) => (value as Filter | null | undefined)?.[key], row);
const hex = new WeakMap<Types.ObjectId, string>();
function hexOf(id: Types.ObjectId): string {
  const known = hex.get(id) ?? id.toHexString();
  hex.set(id, known);
  return known;
}
const plain = (value: unknown) => (value instanceof Types.ObjectId ? hexOf(value) : value instanceof Date ? value.getTime() : value);
const same = (a: unknown, b: unknown) => (plain(a) ?? null) === (plain(b) ?? null);

const OPERATORS: Record<string, (value: unknown, wanted: unknown) => boolean> = {
  $in: (value, wanted) => (wanted as unknown[]).some((one) => same(value, one)),
  $ne: (value, wanted) => !same(value, wanted),
  $gt: (value, wanted) => plain(value)! > plain(wanted)!,
  $gte: (value, wanted) => plain(value)! >= plain(wanted)!,
  $regex: (value, wanted) => new RegExp(wanted as string).test(String(value)),
  $exists: (value, wanted) => (value !== undefined) === wanted,
};

function matcher(filter: Filter): (row: Row) => boolean {
  const conditions = Object.entries(filter).map(([path, wanted]) => {
    const isOperator = wanted !== null && typeof wanted === "object" && Object.keys(wanted)[0]?.startsWith("$");
    const operators = isOperator ? Object.entries(wanted) : [];
    return (row: Row) => {
      const value = at(row, path);
      return isOperator ? operators.every(([name, operand]) => OPERATORS[name](value, operand)) : same(value, wanted);
    };
  });
  return (row) => conditions.every((holds) => holds(row));
}

// An ObjectId does not survive structuredClone
function copy<T>(value: T): T {
  if (value instanceof Types.ObjectId) return value;
  if (value instanceof Date) return new Date(value) as T;
  if (Array.isArray(value)) return value.map(copy) as T;
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, copy(inner)])) as T;
}

function query(found: Row[], one: boolean) {
  const answer = {
    sort(by: Record<string, 1 | -1>) {
      const [[path, direction]] = Object.entries(by);
      found.sort((a, b) => (plain(at(a, path))! > plain(at(b, path))! ? direction : -direction));
      return answer;
    },
    limit(count: number) {
      found = found.slice(0, count);
      return answer;
    },
    lean: async () => (one ? copy(found[0] ?? null) : copy(found)),
  };
  return answer;
}

/** As much of a model as the sync engine's tests ask of one; `project` and the other parts of a row they leave out match nothing, so they are ignored */
export function fakeCollection(rows: () => Row[], ignored: string[], defaults: () => object = () => ({})) {
  const find = (filter: Filter) => rows().filter(matcher(Object.fromEntries(Object.entries(filter).filter(([path]) => !ignored.includes(path)))));
  return {
    find: (filter: Filter) => query(find(filter), false),
    findOne: (filter: Filter) => query(find(filter), true),
    async create(row: object) {
      const made = { ...defaults(), ...row, _id: new Types.ObjectId() } as Row;
      rows().push(made);
      return copy(made);
    },
    async updateOne(filter: Filter, { $set }: { $set: Filter }) {
      const [row] = find(filter);
      for (const [path, value] of row ? Object.entries($set) : []) {
        const keys = path.split(".");
        const last = keys.pop()!;
        const owner = keys.reduce<Filter>((value, key) => (value[key] ??= {}) as Filter, row);
        owner[last] = copy(value);
      }
      return { matchedCount: row ? 1 : 0 };
    },
  };
}
