// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
import type { Connector } from "../contract";

export const CODA_DEFAULT_HOST = "https://docs.superhuman.com";
export const CODA_FORMER_DEFAULT_HOST = "https://coda.io";

export const coda: Connector = {
  id: "coda",
  feature: "integrations.coda",
  brand: "coda",
  name: "Superhuman Docs (formerly Coda)",
  shortName: "Superhuman Docs",
  blurb: "Mirror tasks into a Superhuman Docs table",
  upsell: "Mirroring this board into a Superhuman Docs (formerly Coda) table is part of Board Planner Pro.",
  fields: [
    { kind: "text", name: "codaDocId", label: "Doc ID" },
    { kind: "text", name: "codaTableId", label: "Table" },
    { kind: "host", name: "codaHost", label: "Host", fallback: CODA_DEFAULT_HOST, formerFallback: CODA_FORMER_DEFAULT_HOST },
    { kind: "secret", name: "codaToken", label: "API Token", host: "codaHost" },
  ],
  target: "codaDocId",
  required: ["codaDocId", "codaTableId", "codaToken"],
  match: { by: "task-key" },
};
