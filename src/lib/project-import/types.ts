export interface ImportOptions {
  key?: string;
  name?: string;
  // A source person's id → an account of this organisation, or null for a placeholder
  people?: Record<string, string | null>;
}

export interface PersonPlan {
  id: string;
  username: string;
  fullName: string;
  rows: number;
  match: { id: string; username: string; fullName: string; active: boolean; chosen: boolean } | null;
  // The role the board gives whoever this person becomes here, when that is an active account
  role: string | null;
}

export interface ImportPreview {
  dryRun: boolean;
  exportedAt: string | null;
  project: { name: string; key: string; sourceKey: string; keyTaken: boolean };
  counts: { tasks: number; comments: number; history: number; sprints: number; boardRules: number; auditEntries: number; files: number; fileBytes: number };
  people: PersonPlan[];
  leftOut: string[];
  storage: { needed: number; stored: number; limit: number };
  refusal: string | null;
  created?: { id: string; key: string; placeholders: number; grants: number };
}
