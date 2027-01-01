// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
"use client";

import type { ReactNode } from "react";
import { CodaPanel, useCodaSettings } from "./coda/settings";
import { JiraPanel, useJiraSettings } from "./jira/settings";
import type { ConnectorId } from "./contract";
import type { ConnectorHost, ConnectorPanelProps, ConnectorSettings } from "./ConnectorSettings";

export interface ConnectorEntry {
  count: number;
  discard: () => void;
  settings: ConnectorSettings;
  render: (props: ConnectorPanelProps) => ReactNode;
}

export function useConnectors(host: ConnectorHost): Record<ConnectorId, ConnectorEntry> {
  const coda = useCodaSettings(host);
  const jira = useJiraSettings(host);
  return {
    coda: { ...unsaved(coda), settings: coda, render: (props) => <CodaPanel {...props} coda={coda} /> },
    jira: { ...unsaved(jira), settings: jira, render: (props) => <JiraPanel {...props} jira={jira} /> },
  };
}

function unsaved({ draft }: ConnectorSettings) {
  return { count: draft.count, discard: draft.discard };
}

/** Not while the plan is unread: that is not a Free one */
export function needsPlan({ settings }: ConnectorEntry): boolean {
  const { plan } = settings;
  return !plan.loading && !plan.error && !plan.entitled;
}
