import { createHash } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";

/** Rewrites a version 1 commit-graph so that it gives `child` the one parent `parent`, past any generation cut-off. */
export function reparentInGraph(path: string, child: string, parent: string): void {
  const graph = readFileSync(path);
  const chunks: Record<string, number> = {};
  for (let at = 8; at < 8 + 12 * graph[6]; at += 12) {
    chunks[graph.toString("latin1", at, at + 4)] = Number(graph.readBigUInt64BE(at + 4));
  }
  const total = graph.readUInt32BE(chunks.OIDF + 255 * 4);
  const ids = Array.from({ length: total }, (_, n) => graph.toString("hex", chunks.OIDL + n * 20, chunks.OIDL + n * 20 + 20));
  const row = chunks.CDAT + ids.indexOf(child) * 36;
  graph.writeUInt32BE(ids.indexOf(parent), row + 20);
  graph.writeUInt32BE(((100 << 2) | (graph.readUInt32BE(row + 28) & 3)) >>> 0, row + 28);
  createHash("sha1").update(graph.subarray(0, -20)).digest().copy(graph, graph.length - 20);
  chmodSync(path, 0o644);
  writeFileSync(path, graph);
}
