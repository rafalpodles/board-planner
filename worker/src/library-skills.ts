import { Skill, SkillOrigin } from "./skills.js";

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

function originOf(value: unknown): SkillOrigin {
  const source = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const [ref, path] = [textOf(source.ref), textOf(source.path)];
  return { kind: textOf(source.kind) || "manual", address: textOf(source.address), ...(ref ? { ref } : {}), ...(path ? { path } : {}), commit: textOf(source.commit) };
}

/** The skills people chose for the agent, as the claim hands them over. Their files are text, a script's too, and the worker runs none. */
export function parseLibrarySkills(value: unknown): Skill[] {
  return (Array.isArray(value) ? value : []).flatMap((entry): Skill[] => {
    const { name, description, source, revision, files } = (entry ?? {}) as Record<string, unknown>;
    if (typeof name !== "string" || !Array.isArray(files)) return [];
    const texts = files.flatMap((file) => {
      const { path, text } = (file ?? {}) as Record<string, unknown>;
      return typeof path === "string" && typeof text === "string" ? [{ path, content: Buffer.from(text) }] : [];
    });
    return [
      {
        name,
        description: textOf(description),
        from: `skill library/${name}`,
        chosen: true,
        origin: originOf(source),
        ...(Number.isSafeInteger(revision) ? { revision: revision as number } : {}),
        files: texts,
      },
    ];
  });
}
