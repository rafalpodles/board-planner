"use client";

import { useRef, useState } from "react";
import { PageContent } from "@/components/shell/PageContent";
import { PageHeader } from "@/components/shell/PageHeader";
import { Button } from "@/components/ui/Button";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { useProjects } from "@/hooks/use-projects";
import { useAuth } from "@/hooks/use-auth";
import { useStore } from "./store";
import { AgentList, BlockList, Section } from "./components/lists";
import {
  EditBlockDialog,
  NewAgentDialog,
  NewGateDialog,
  NewStepDialog,
} from "./components/dialogs";
import { SkillCatalog } from "./components/skills";
import { ApiAgentBlock } from "@/types";
import { Loading } from "@/components/ui/Spinner";
import { Tabs, TabPanel } from "@/components/ui/Tabs";

type Tab = "agents" | "gates" | "steps" | "skills";

const TABS: { id: Tab; label: string; action: string }[] = [
  { id: "agents", label: "Agents", action: "New Agent" },
  { id: "gates", label: "Gates", action: "New Gate" },
  { id: "steps", label: "Steps", action: "New Step" },
  { id: "skills", label: "Skills", action: "New Skill" },
];

export default function AgentsPage() {
  const { projects } = useProjects();
  const { isAdmin } = useAuth();
  const store = useStore();

  const [tab, setTab] = useState<Tab>("agents");
  const [dialog, setDialog] = useState<Tab | "github" | null>(null);
  const [editing, setEditing] = useState<ApiAgentBlock | null>(null);
  const actionButton = useRef<HTMLButtonElement>(null);

  const current = TABS.find((t) => t.id === tab) ?? TABS[0];
  // A step block's prompt is what runs on somebody's machine, so authoring one is instance-admin
  // (BP-345). Composing an agent out of blocks that already exist is open to everyone, so the
  // action is only withheld on the tabs where it would 403.
  const mayAct = tab === "agents" || isAdmin;

  if (store.loading) {
    return (
      <>
        <PageHeader title="Agents" subtitle="Ways of getting a task done" />
        <Loading label="Loading the catalog" />
      </>
    );
  }

  // Not the empty state: "you have not created an agent yet" is a claim about what this person
  // has, and a read that never answered supports no claim about it. A reload that fails after a
  // mutation keeps the catalog it already has and says the refresh failed above it — replacing a
  // populated screen would be its own false claim.
  // Every tab, not just the first: an instance with gates but no agents was still holding blocks
  // on screen when the guard asked only about agents
  const holdsNothing =
    !store.allAgents.length && !store.allSteps.length && !store.allGates.length;

  if (store.failed && holdsNothing) {
    return (
      <>
        <PageHeader title="Agents" subtitle="Ways of getting a task done" />
        <LoadFailed
          testId="agents-catalog-error"
          className="py-12"
          message="Failed to load the catalog."
          onRetry={store.retry}
        />
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="Agents"
        subtitle="Ways of getting a task done"
        actions={
          mayAct ? (
            <>
              {tab === "skills" && (
                <Button variant="secondary" size="sm" onClick={() => setDialog("github")}>
                  Add from GitHub
                </Button>
              )}
              <Button ref={actionButton} size="sm" onClick={() => setDialog(tab)}>
                {current.action}
              </Button>
            </>
          ) : (
            <p className="text-dense text-text-muted">
              An admin authors {tab}
            </p>
          )
        }
      />

      <PageContent width="default">
        {store.failed && (
          <LoadFailed
            testId="agents-catalog-stale"
            variant="row"
            message="Failed to refresh the catalog, so what follows may be out of date."
            busy={store.refreshing}
            onRetry={store.reload}
          />
        )}

        <Tabs label="Catalog" idBase="catalog" tabs={TABS} value={tab} onChange={setTab} className="mb-6" />

        <TabPanel idBase="catalog" id="agents" selected={tab === "agents"}>
          <Section title="Mine" hint="Agents you created. Only you can pick them.">
            <AgentList
              rows={store.allAgents.filter((a) => a.scope === "user")}
              empty="You have not created an agent yet."
              onDelete={store.removeAgent}
            />
          </Section>
          <Section
            title="Per Project"
            hint="Created by a project owner, and usable only on that project."
          >
            <AgentList
              rows={store.allAgents.filter((a) => a.scope === "project")}
              empty="No project has its own agent."
              onDelete={store.removeAgent}
            />
          </Section>
          <Section title="Global" hint="Ship with Board Planner. Available on every project.">
            <AgentList rows={store.allAgents.filter((a) => a.scope === "global")} empty="None." />
          </Section>
        </TabPanel>

        <TabPanel idBase="catalog" id="gates" selected={tab === "gates"}>
          <Section
            title="Gates"
            hint="Checks that can stop a change. A gate never edits anything: it only says yes or no."
          >
            <BlockList
              rows={store.allGates}
              onDelete={isAdmin ? store.removeBlock : undefined}
              onEdit={setEditing}
              returnFocusTo={actionButton}
            />
          </Section>
        </TabPanel>

        <TabPanel idBase="catalog" id="steps" selected={tab === "steps"}>
          <Section
            title="Steps"
            hint="Work an agent does. Each step is its own session, with a fresh head."
          >
            <BlockList
              rows={store.allSteps}
              onDelete={isAdmin ? store.removeBlock : undefined}
              onEdit={setEditing}
              returnFocusTo={actionButton}
            />
          </Section>
        </TabPanel>

        <TabPanel idBase="catalog" id="skills" selected={tab === "skills"}>
          <SkillCatalog
            active={tab === "skills"}
            mayChange={isAdmin}
            creating={dialog === "skills"}
            finding={dialog === "github"}
            onCreated={() => setDialog(null)}
            returnFocusTo={actionButton}
          />
        </TabPanel>
      </PageContent>

      <EditBlockDialog
        block={editing}
        readOnly={!isAdmin}
        onClose={() => setEditing(null)}
        onSave={store.updateBlock}
      />
      <NewAgentDialog
        open={dialog === "agents"}
        projects={projects}
        onClose={() => setDialog(null)}
        onCreate={store.addAgent}
      />
      <NewGateDialog
        open={dialog === "gates"}
        onClose={() => setDialog(null)}
        onCreate={store.addBlock}
      />
      <NewStepDialog
        open={dialog === "steps"}
        onClose={() => setDialog(null)}
        onCreate={store.addBlock}
      />
    </>
  );
}
