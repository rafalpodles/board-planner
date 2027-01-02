type Row = Record<string, unknown>;
type Filter = Record<string, unknown>;

const same = (a: unknown, b: unknown) => String(a) === String(b);

const KNOWN = new Set(["$in", "$nin", "$ne", "$regex", "$options"]);

function matchesValue(actual: unknown, wanted: unknown): boolean {
  // Mongo matches null against a missing field too
  if (wanted === null) return actual === null || actual === undefined;
  if (wanted && typeof wanted === "object" && !Array.isArray(wanted) && !(wanted instanceof Date)) {
    const condition = wanted as Record<string, unknown>;
    // A query this fake cannot run must fail loudly: silently matching nothing satisfies every negative assertion
    for (const key of Object.keys(condition)) {
      if (key.startsWith("$") && !KNOWN.has(key)) throw new Error(`memoryDb does not understand ${key}`);
    }
    if ("$in" in condition) return (condition.$in as unknown[]).some((w) => matchesValue(actual, w));
    if ("$nin" in condition) return !(condition.$nin as unknown[]).some((w) => matchesValue(actual, w));
    if ("$ne" in condition) return !matchesValue(actual, condition.$ne);
    if ("$regex" in condition) {
      return new RegExp(String(condition.$regex), String(condition.$options ?? "")).test(String(actual ?? ""));
    }
  }
  if (Array.isArray(actual)) return actual.some((item) => same(item, wanted));
  return same(actual, wanted);
}

// A path through an array names every element, as in Mongo
function valuesAt(value: unknown, [key, ...rest]: string[]): unknown[] {
  if (key === undefined) return [value];
  if (Array.isArray(value)) return value.flatMap((item) => valuesAt(item, [key, ...rest]));
  return valuesAt((value as Row | null | undefined)?.[key], rest);
}

function put(row: Row, path: string, value: unknown, elements: Filter[] = []): void {
  const [head, ...rest] = path.split(".");
  const name = /^\$\[(\w+)\]$/.exec(rest[0] ?? "")?.[1];
  if (name) {
    const wanted = elements.find((filter) => Object.keys(filter).every((key) => key.startsWith(`${name}.`)));
    if (!wanted) throw new Error(`memoryDb has no array filter for ${name}`);
    const condition = Object.fromEntries(Object.entries(wanted).map(([key, sought]) => [key.slice(name.length + 1), sought]));
    row[head] = (row[head] as Row[]).map((item) => {
      if (!matches(item, condition)) return item;
      const changed = { ...item };
      put(changed, rest.slice(1).join("."), value, elements);
      return changed;
    });
    return;
  }
  if (rest.length === 0) {
    row[head] = value;
    return;
  }
  const inner = { ...((row[head] as Row | undefined) ?? {}) };
  put(inner, rest.join("."), value, elements);
  row[head] = inner;
}

export function matches(row: Row, filter: Filter): boolean {
  return Object.entries(filter).every(([key, wanted]) => {
    if (key.startsWith("$") && key !== "$or") throw new Error(`memoryDb does not understand ${key}`);
    if (key === "$or") return (wanted as Filter[]).some((branch) => matches(row, branch));
    if (key.includes(".") && /"\$(ne|nin)"/.test(JSON.stringify(wanted ?? null))) throw new Error(`memoryDb does not negate the path ${key}`);
    return valuesAt(row, key.split(".")).some((value) => matchesValue(value, wanted));
  });
}

// What `.select()` asks for, so a query that forgets a field it reads is as blind here as it is in Mongo
function project(row: Row, fields: string[] | null): Row {
  if (!fields) return { ...row };
  const out: Row = { _id: row._id };
  for (const field of fields) if (field in row) out[field] = row[field];
  return out;
}

/**
 * A scoped database held in memory, whose filters really select: a fake that returns its seed
 * whatever it is asked cannot tell a query on the right person from one on everybody. Understands
 * equality, $or, $in, $nin, $ne and $regex, paths into a subdocument, sort and limit on strings, distinct, and
 * $set (with array filters) / $unset / $pull in updates.
 */
export function memoryDb(seed: Record<string, Row[]> = {}) {
  const store: Record<string, Row[]> = Object.fromEntries(Object.entries(seed).map(([name, rows]) => [name, rows.map((r) => ({ ...r }))]));
  const calls: { model: string; op: string; filter: Filter; options?: unknown }[] = [];
  const rowsOf = (name: string) => (store[name] ??= []);

  const apply = (row: Row, update: Record<string, Record<string, unknown>>, options?: unknown) => {
    const elements = (options as { arrayFilters?: Filter[] } | undefined)?.arrayFilters;
    for (const [field, value] of Object.entries(update.$set ?? {})) put(row, field, value, elements);
    for (const field of Object.keys(update.$unset ?? {})) delete row[field];
    for (const [field, value] of Object.entries(update.$pull ?? {})) {
      row[field] = (row[field] as unknown[]).filter((item) => !same(item, value));
    }
  };

  const model = (name: string) => ({
    find: (filter: Filter = {}) => {
      const call: { model: string; op: string; filter: Filter; options?: unknown } = { model: name, op: "find", filter };
      calls.push(call);
      let fields: string[] | null = null;
      let max = Infinity;
      let order: [string, number][] = [];
      const chain = {
        select: (list: string) => {
          fields = list.split(/\s+/).filter(Boolean);
          return chain;
        },
        sort: (spec: Record<string, number> = {}) => {
          order = Object.entries(spec);
          return chain;
        },
        limit: (n: number) => {
          max = n;
          call.options = { ...(call.options as object), limit: n };
          return chain;
        },
        lean: async () =>
          rowsOf(name)
            .filter((row) => matches(row, filter))
            .sort((a, b) => {
              for (const [key, direction] of order) {
                // Compared as text, so a Date or a number would be ordered wrongly and silently
                for (const value of [a[key], b[key]]) {
                  if (value != null && typeof value !== "string") throw new Error(`memoryDb sorts text only, not ${key}`);
                }
                const x = String(a[key] ?? "");
                const y = String(b[key] ?? "");
                if (x !== y) return (x < y ? -1 : 1) * direction;
              }
              return 0;
            })
            .slice(0, max)
            .map((row) => project(row, fields)),
      };
      return chain;
    },
    findById: (id: unknown) => {
      calls.push({ model: name, op: "findById", filter: { _id: id } });
      const found = rowsOf(name).find((row) => same(row._id, id));
      let fields: string[] | null = null;
      const chain = {
        select: (list: string) => {
          fields = list.split(/\s+/).filter(Boolean);
          return chain;
        },
        lean: async () => (found ? project(found, fields) : null),
      };
      return chain;
    },
    distinct: async (field: string, filter: Filter = {}) => {
      calls.push({ model: name, op: "distinct", filter });
      const seen = new Map<string, unknown>();
      for (const row of rowsOf(name).filter((r) => matches(r, filter))) {
        for (const item of valuesAt(row, field.split(".")).flat()) {
          if (item !== null && item !== undefined) seen.set(String(item), item);
        }
      }
      return [...seen.values()];
    },
    deleteMany: async (filter: Filter) => {
      calls.push({ model: name, op: "deleteMany", filter });
      store[name] = rowsOf(name).filter((row) => !matches(row, filter));
    },
    updateOne: async (filter: Filter, update: Record<string, Record<string, unknown>>, options?: unknown) => {
      calls.push({ model: name, op: "updateOne", filter, options });
      const row = rowsOf(name).find((r) => matches(r, filter));
      if (row) apply(row, update, options);
    },
    updateMany: async (filter: Filter, update: Record<string, Record<string, unknown>>, options?: unknown) => {
      calls.push({ model: name, op: "updateMany", filter, options });
      for (const row of rowsOf(name).filter((r) => matches(r, filter))) apply(row, update, options);
    },
  });

  const models = new Map<string, ReturnType<typeof model>>();
  const db = new Proxy({} as Record<string, unknown>, {
    get: (_t, name: string) => {
      if (!models.has(name)) models.set(name, model(name));
      return models.get(name);
    },
  });
  return { db: db as never, store, calls, rows: (name: string) => rowsOf(name) };
}
