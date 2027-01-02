"use client";

import { useState } from "react";
import { DragEndEvent, DragStartEvent } from "@dnd-kit/core";
import { arrayMove } from "@dnd-kit/sortable";
import { AGENT_BUCKETS, AgentBucket, AgentComposition, ApiAgentBlock } from "@/types";
import { BUCKET_PREFIX, Entry, Lookup, NEW_PREFIX } from "./components/blocks";
import { emptyComposition } from "./catalog";
import { landsAfter } from "./drag";
import { normaliseComposition } from "@/lib/agent-rules";

type Entries = Record<AgentBucket, Entry[]>;

let counter = 0;
const nextUid = () => `e${++counter}`;

// An entry carries a uid because the same block may appear twice; the stored composition is keys.
function toEntries(composition: AgentComposition): Entries {
  const out = {} as Entries;
  for (const bucket of AGENT_BUCKETS) {
    out[bucket] = (composition[bucket] ?? []).map((entry) => ({
      uid: nextUid(),
      key: entry.key,
      params: entry.params,
    }));
  }
  return out;
}

function toComposition(entries: Entries): AgentComposition {
  const out = {} as AgentComposition;
  for (const bucket of AGENT_BUCKETS) {
    out[bucket] = entries[bucket].map((e) => ({ key: e.key, params: e.params }));
  }
  return out;
}

export function sameComposition(a: AgentComposition, b: AgentComposition | undefined): boolean {
  return JSON.stringify(normaliseComposition(a)) === JSON.stringify(normaliseComposition(b));
}

export const sameSkills = (a: readonly string[], b: readonly string[] = []) => a.length === b.length && a.every((id) => b.includes(id));

/** The ids of the skills the agent is to have, taken over from a newer agent only while nothing was changed here */
export function useChosenSkills(source: string[] | undefined) {
  const [chosen, setChosen] = useState<string[]>(source ?? []);
  const [seededFrom, setSeededFrom] = useState(source);
  if (source && source !== seededFrom) {
    if (!seededFrom || sameSkills(chosen, seededFrom)) setChosen(source);
    setSeededFrom(source);
  }
  return {
    chosen,
    add: (id: string) => setChosen((before) => (before.includes(id) ? before : [...before, id])),
    remove: (id: string) => setChosen((before) => before.filter((one) => one !== id)),
  };
}

export function useComposition(source: AgentComposition | undefined, lookup: Lookup) {
  const [entries, setEntries] = useState<Entries>(() => toEntries(source ?? emptyComposition()));
  const [dragging, setDragging] = useState<ApiAgentBlock | null>(null);

  // Seeded during render: an effect's first frame would read as unsaved. A newer agent replaces
  // the editor only while nothing was changed here, so a refetch never undoes somebody's work
  const [seededFrom, setSeededFrom] = useState(source);
  if (source && source !== seededFrom) {
    if (!seededFrom || sameComposition(toComposition(entries), seededFrom)) setEntries(toEntries(source));
    setSeededFrom(source);
  }

  const bucketOf = (uid: string) =>
    AGENT_BUCKETS.find((bucket) => entries[bucket].some((e) => e.uid === uid));

  const keyOf = (uid: string) => {
    for (const bucket of AGENT_BUCKETS) {
      const found = entries[bucket].find((e) => e.uid === uid);
      if (found) return found.key;
    }
    return undefined;
  };

  function resolveTarget(overId: string): { bucket: AgentBucket; index: number } | null {
    if (overId.startsWith(BUCKET_PREFIX)) {
      const bucket = overId.slice(BUCKET_PREFIX.length) as AgentBucket;
      return { bucket, index: entries[bucket].length };
    }
    const bucket = bucketOf(overId);
    if (!bucket) return null;
    return { bucket, index: entries[bucket].findIndex((e) => e.uid === overId) };
  }

  function onDragStart({ active }: DragStartEvent) {
    const id = String(active.id);
    const key = id.startsWith(NEW_PREFIX) ? id.slice(NEW_PREFIX.length) : keyOf(id);
    setDragging(lookup(key ?? "") ?? null);
  }

  function onDragEnd({ active, over, collisions }: DragEndEvent) {
    setDragging(null);
    if (!over) return;

    const activeId = String(active.id);
    const target = resolveTarget(String(over.id));
    if (!target) return;
    // An insert, unlike a move within its own bucket, has no arrayMove to decide which side it lands
    const inserting = activeId.startsWith(NEW_PREFIX) || bucketOf(activeId) !== target.bucket;
    if (inserting && landsAfter(collisions?.[0])) target.index += 1;

    if (activeId.startsWith(NEW_PREFIX)) {
      const key = activeId.slice(NEW_PREFIX.length);
      setEntries((prev) => {
        const next = { ...prev, [target.bucket]: [...prev[target.bucket]] };
        next[target.bucket].splice(target.index, 0, { uid: nextUid(), key });
        return next;
      });
      return;
    }

    const from = bucketOf(activeId);
    if (!from) return;

    setEntries((prev) => {
      const fromIndex = prev[from].findIndex((e) => e.uid === activeId);
      if (from === target.bucket) {
        if (fromIndex === target.index) return prev;
        return { ...prev, [from]: arrayMove(prev[from], fromIndex, target.index) };
      }
      const moved = prev[from][fromIndex];
      const nextTo = [...prev[target.bucket]];
      nextTo.splice(target.index, 0, moved);
      return {
        ...prev,
        [from]: prev[from].filter((e) => e.uid !== activeId),
        [target.bucket]: nextTo,
      };
    });
  }

  /**
   * Adding without dragging. The drag is the only way a block reaches a bucket, and it is the one
   * gesture a keyboard and a touch screen are worst at — dnd-kit announced the pick-up and then
   * refused to move (BP-455). Appends, because a bucket is an ordered sequence and the end is the
   * only position a control with no pointer can mean.
   */
  function addTo(bucket: AgentBucket, key: string) {
    setEntries((prev) => ({ ...prev, [bucket]: [...prev[bucket], { uid: nextUid(), key }] }));
  }

  function remove(uid: string) {
    setEntries((prev) => {
      const bucket = AGENT_BUCKETS.find((b) => prev[b].some((e) => e.uid === uid));
      if (!bucket) return prev;
      return { ...prev, [bucket]: prev[bucket].filter((e) => e.uid !== uid) };
    });
  }

  return {
    entries,
    dragging,
    composition: toComposition(entries),
    onDragStart,
    onDragEnd,
    addTo,
    remove,
  };
}
