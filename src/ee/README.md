# Enterprise Edition (`src/ee/`)

Everything under this directory is licensed under [`src/ee/LICENSE`](./LICENSE), not under the
AGPL that covers the rest of the repository. Reading, building and modifying it needs nothing;
running it in production needs a valid Board Planner subscription or licence key.

The boundary is enforced two ways:

- `src/ee/ee-boundary.test.ts` fails if any `.ts` or `.tsx` source file here (tests excluded) does
  not begin with the header line below, or if either LICENSE file goes missing.
- Outside pull requests that touch this directory are closed. See [CONTRIBUTING.md](../../CONTRIBUTING.md).

Every source file here starts with:

```ts
// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
```

`connectors/coda/` is the first paid connector (BP-651), gated by `integrations.coda`. The product is now called
Superhuman Docs, which is what the interface says; the `coda*` fields, the route and the feature key keep the
old name, since they are stored data and licence payload (BP-852).

## Adding a connector

A connector is a `Connector` (`connectors/contract.ts`): its own feature key, its settings as typed fields, what has
to be filled in before a sync, and how a task is recognised on the other side. Everything that has to know about a
project field reads it from the registry in `connectors/index.ts`: the schema, the permission, sealing, stripping a
secret from responses, the export and the audit log, dropping a token when its host moves, and the plan check on a
write. `connectors/registry.test.ts` checks the registry for every connector, and the project route's
`route.connectors.test.ts` puts a connector that uses every kind of field through the write itself.

1. Add the feature key to `FEATURE_KEYS` in `src/lib/entitlements.ts`, and the id to `ConnectorId`.
2. Write `connectors/<id>/definition.ts` and add it to `CONNECTORS`.
3. Write the sync on `connectors/sync.ts`: `syncContext` loads the project, refuses an unfinished setup and opens the
   token; `fromUpstream` turns what the other service threw into a 502; `answerSync` answers the route.
4. Add `src/app/api/projects/[projectId]/<id>/sync/route.ts`, behind `integration.manage` and
   `requireEntitlement(<connector>.feature, …)`, and its group in `e2e/route-groups.json`.
5. Write the settings form with `useConnectorSettings` and `ConnectorPanel`, and add it to `connectors/panels.tsx`.
6. Add the fields to `UpdateProjectRequest` and `ApiProject` in `src/types/index.ts`, and a mark to `BrandIcon`.
