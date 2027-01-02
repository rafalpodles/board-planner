import { NextResponse } from "next/server";
import { isValidObjectId } from "mongoose";
import { rendersBlank } from "@/lib/identifiers";
import { withProjectPermission, withTaskPermission } from "@/lib/middleware";
import { readAuthenticatedJsonBody } from "@/lib/request-body";
import { askPerson, questionOf } from "@/lib/session-questions";
import { holdActorOf, refusalBody } from "@/lib/task-hold";
import { MAX_OPTION_CHARS, MAX_QUESTION_CHARS, MAX_QUESTION_OPTIONS, MAX_REASON_CHARS, toApiQuestion } from "@/lib/task-question-record";

export const ASKING_NEEDS_AN_AGENT = "Only an agent connected over MCP or with an API token asks here; in the app, write a comment.";
const NO_QUESTION = "The task keeps no such question.";

const refused = (error: string, status = 400) => NextResponse.json({ error }, { status });

/** Refused rather than cut: an agent can shorten its own words, and a person would not know some were missing */
function readText(name: string, value: unknown, max: number): string | { error: string } {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") return { error: `${name} must be text` };
  const text = rendersBlank(value) ? "" : value.trim();
  return text.length > max ? { error: `${name} can be at most ${max} characters` } : text;
}

function readAsked(body: Record<string, unknown>) {
  const text = readText("question", body.question, MAX_QUESTION_CHARS);
  if (typeof text !== "string") return text;
  if (!text) return { error: "question is required" };
  const reason = readText("reason", body.reason, MAX_REASON_CHARS);
  if (typeof reason !== "string") return reason;

  const sent = body.options ?? [];
  if (!Array.isArray(sent) || sent.length > MAX_QUESTION_OPTIONS) return { error: `options must be a list of at most ${MAX_QUESTION_OPTIONS}` };
  const options: string[] = [];
  for (const each of sent) {
    const option = readText("an option", each, MAX_OPTION_CHARS);
    if (typeof option !== "string") return option;
    if (!option) return { error: "an option cannot be empty" };
    if (!options.includes(option)) options.push(option);
  }

  const recommended = readText("recommended", body.recommended, MAX_OPTION_CHARS);
  if (typeof recommended !== "string") return recommended;
  if (recommended && !options.includes(recommended)) return { error: "recommended must be one of the options, word for word" };
  return { text, reason, options, recommended };
}

export const POST = withTaskPermission("move", async (request, { params, user, db }) => {
  const { projectId, taskId } = await params;
  if (!isValidObjectId(taskId)) return refused("Invalid task id");
  const actor = holdActorOf(user, request);
  if (actor.kind !== "connection") return refused(ASKING_NEEDS_AN_AGENT, 403);

  const body = await readAuthenticatedJsonBody(request);
  if (!body.ok) return body.response;
  const asked = readAsked(body.value ?? {});
  if ("error" in asked) return refused(asked.error);

  const result = await askPerson(db, { projectId, taskId }, actor, asked);
  if (!result.ok) return NextResponse.json(refusalBody(result), { status: result.status });
  return NextResponse.json({ question: toApiQuestion(result.question) }, { status: 201 });
});

export const GET = withProjectPermission("project.read", async (request, { params, user, db }) => {
  const { projectId, taskId } = await params;
  if (!isValidObjectId(taskId)) return refused("Invalid task id");
  const questionId = new URL(request.url).searchParams.get("id") ?? undefined;
  const read = await questionOf(db, { projectId, taskId, questionId }, holdActorOf(user, request));
  return read ? NextResponse.json({ question: toApiQuestion(read.question, false, read.plan), holding: read.holding }) : refused(NO_QUESTION, 404);
});
