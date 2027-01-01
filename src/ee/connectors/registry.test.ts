import { describe, expect, it } from "vitest";
import { Project } from "@/models/project";
import { FEATURE_KEYS } from "@/lib/entitlements";
import { tokensInvalidatedByHostChange } from "@/lib/host-bound-secrets";
import { permissionForProjectField } from "@/lib/project-field-permissions";
import { sanitizeProjectSecrets } from "@/lib/project-secrets";
import { dropSecrets } from "@/lib/secret-paths";
import { settingLabel } from "@/lib/audit-readable";
import { describeSettingsChanges } from "@/lib/settings-audit";
import { DEFAULT_ORGANISATION_ID } from "@/lib/organisation-field";
import { CONNECTORS } from "./index";
import { fieldsOfKind } from "./contract";

describe("the connector registry", () => {
  it("gives every connector a feature key of its own", () => {
    const features = CONNECTORS.map((connector) => connector.feature);
    expect(new Set(features).size).toBe(features.length);
    for (const feature of features) expect(FEATURE_KEYS).toContain(feature);
  });

  it("names every field once across connectors", () => {
    const names = CONNECTORS.flatMap((connector) => connector.fields.map((field) => field.name));
    expect(new Set(names).size).toBe(names.length);
  });
});

describe.each(CONNECTORS.map((connector) => [connector.id, connector] as const))("the %s connector", (_id, connector) => {
  const names = connector.fields.map((field) => field.name);

  it("points its target and requirements at its own fields", () => {
    for (const name of [connector.target, ...connector.required]) expect(names).toContain(name);
  });

  it("stores every field on a project, behind the integrations permission, under a readable audit label", () => {
    for (const field of connector.fields) {
      expect(Project.schema.path(field.name), field.name).toBeDefined();
      expect(permissionForProjectField(field.name)).toBe("integration.manage");
      if (field.kind !== "secret") expect(settingLabel(field.name)).toBe(`${connector.shortName} ${field.label}`);
    }
  });

  it("never lets a secret out: not in a response, the export or the audit log", () => {
    const secrets = fieldsOfKind(connector, "secret");
    expect(secrets.length).toBeGreaterThan(0);
    for (const { name } of secrets) {
      const answered = sanitizeProjectSecrets({ [name]: "sealed-value" }, DEFAULT_ORGANISATION_ID);
      expect(answered).not.toHaveProperty(name);
      expect(answered).toHaveProperty(`${name}Set`, true);
      expect(dropSecrets("Project", { [name]: "sealed-value" })).not.toHaveProperty(name);
      const lines = describeSettingsChanges({ [name]: "" }, { [name]: "sealed-value" }, [name]);
      expect(lines.join()).toBe(`${connector.shortName} token set`);
    }
  });

  it("drops a secret when the host it was issued for moves", () => {
    for (const secret of fieldsOfKind(connector, "secret")) {
      expect(fieldsOfKind(connector, "host").map((field) => field.name)).toContain(secret.host);
      const before = { [secret.host]: "https://a.example.com", [secret.name]: "sealed-value" };
      const dropped = tokensInvalidatedByHostChange({ [secret.host]: "https://b.example.com" }, before);
      expect(dropped.map((pair) => pair.token)).toEqual([secret.name]);
    }
  });
});
