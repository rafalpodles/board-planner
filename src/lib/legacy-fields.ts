import { ApiLabel, DEFAULT_OPTION_COLOR, Difficulty, ICustomField } from "@/types";

/** The sizes the seeded Difficulty field offers; nothing else keys on them now */
const DIFFICULTIES: Difficulty[] = ["S", "M", "L", "XL"];

/**
 * CP-213 turns `component`, `difficulty` and `labels` from columns on the task into
 * ordinary project fields. Seeding reproduces today's behaviour exactly, so the
 * morning after the migration nothing looks different — the three are simply
 * editable now.
 *
 * CP-214 removed the columns themselves; what is left here is the seeding a new
 * project still needs and the lookup src/migrations/0002-legacy-fields.ts uses.
 */
export const LEGACY_FIELD_NAMES = {
  component: "Component",
  difficulty: "Difficulty",
  labels: "Labels",
} as const;

export type LegacyFieldKey = keyof typeof LEGACY_FIELD_NAMES;

// Matches --color-difficulty-* in globals.css, so a migrated badge keeps its colour
const DIFFICULTY_COLORS: Record<string, string> = {
  S: "#4ade80",
  M: "#60a5fa",
  L: "#fbbf24",
  XL: "#f87171",
};

type SeedInput = {
  components?: string[];
  labels?: ApiLabel[];
};

/** The three definitions a project should have, in the order they belong in the form */
export function legacyFieldSeeds(project: SeedInput): Omit<ICustomField, "_id">[] {
  return [
    {
      name: LEGACY_FIELD_NAMES.component,
      fieldType: "dropdown",
      options: (project.components || []).map((value, index) => ({
        id: value,
        value,
        color: DEFAULT_OPTION_COLOR,
        order: index,
      })),
      required: false,
      order: 0,
      showOnCard: true,
      showInList: true,
      filterable: true,
      archived: false,
    },
    {
      name: LEGACY_FIELD_NAMES.difficulty,
      // S → XL, not alphabetical: sorting by difficulty has to keep its meaning,
      // which is the reason options carry an order at all
      fieldType: "dropdown",
      options: DIFFICULTIES.map((value, index) => ({
        id: value,
        value,
        color: DIFFICULTY_COLORS[value] || DEFAULT_OPTION_COLOR,
        order: index,
      })),
      required: false,
      order: 1,
      showOnCard: true,
      showInList: true,
      filterable: true,
      archived: false,
    },
    {
      name: LEGACY_FIELD_NAMES.labels,
      fieldType: "multiselect",
      // The option id IS the label's id, so `task.labels` is already a valid value
      // and no task data has to be rewritten
      options: (project.labels || []).map((label, index) => ({
        id: label._id,
        value: label.name,
        color: label.color || DEFAULT_OPTION_COLOR,
        order: index,
      })),
      required: false,
      order: 2,
      showOnCard: true,
      showInList: false,
      filterable: true,
      archived: false,
    },
  ] as Omit<ICustomField, "_id">[];
}

type FieldLike = { _id: unknown; name: string };

export function findLegacyField<T extends FieldLike>(
  fields: T[] | undefined,
  key: LegacyFieldKey
): T | undefined {
  const name = LEGACY_FIELD_NAMES[key].toLowerCase();
  return (fields || []).find((f) => f.name.toLowerCase() === name);
}
