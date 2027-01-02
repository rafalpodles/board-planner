"use client";

import { useId, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/Button";
import { Checkbox } from "@/components/ui/Checkbox";
import { Tag } from "@/components/ui/Tag";
import { MAX_PICKED, MAX_PICKED_CHARS } from "@/lib/send-back-words";
import type { ApiPullRequestComment, ApiPullRequestComments, PickedComment } from "@/types";

const LONG_CHARS = 400;
const LONG_LINES = 6;

/** "ann on src/a.ts:12", which is how one comment is told from another in a sentence */
export const nameOfComment = ({ author, place }: Pick<PickedComment, "author" | "place">) => (place ? `${author} on ${place}` : author);

const isLong = (text: string) => text.length > LONG_CHARS || text.split("\n").length > LONG_LINES;

/** What anybody may have written, so it is shown as plain text: no link, picture or markup of its own */
function Comment({ comment, whole, tags, children }: { comment: PickedComment; whole?: "always" | "never"; tags?: ReactNode; children?: (ids: { name: string; text: string }) => ReactNode }) {
  const id = useId();
  const [opened, setOpened] = useState(false);
  const { author, bot, place, resolved, outdated, text, at, url } = comment;
  const folds = isLong(text) && whole !== "always";
  const when = at ? new Date(at).toLocaleString() : "";
  return (
    <li className="flex items-start gap-3 border-b border-border px-3 py-3 last:border-b-0">
      {children?.({ name: `${id}-name`, text: `${id}-text` })}
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-meta text-text-muted">
          <span id={`${id}-name`} className="min-w-0 [overflow-wrap:anywhere]">
            <span className="font-medium text-text">{author}</span>
            {place && <> {place}</>}
          </span>
          {bot && <Tag>Bot</Tag>}
          {resolved && <Tag>Resolved</Tag>}
          {outdated && <Tag>Outdated</Tag>}
          {tags}
          {url ? (
            <a href={url} target="_blank" rel="noopener noreferrer" className="focus-ring rounded-tag hover:underline">
              <span className="sr-only">Comment by {nameOfComment(comment)}, </span>
              {when || "GitHub"}
            </a>
          ) : (
            when && <span>{when}</span>
          )}
        </div>
        <p id={`${id}-text`} className={`whitespace-pre-wrap text-body text-text [overflow-wrap:anywhere] ${folds && !opened ? "line-clamp-6" : ""}`}>
          {text}
        </p>
        {folds && whole !== "never" && (
          <Button type="button" variant="link" size="sm" className="self-start" aria-expanded={opened} aria-controls={`${id}-text`} onClick={() => setOpened(!opened)}>
            {opened ? "Show Less" : "Show More"}
          </Button>
        )}
      </div>
    </li>
  );
}

const LIST = "overflow-y-auto rounded-control border border-border";

export function SentComments({ comments }: { comments: PickedComment[] }) {
  return (
    <ul className={LIST} aria-label="Picked Comments" data-testid="sent-back-comments">
      {comments.map((comment, index) => (
        <Comment key={index} comment={comment} />
      ))}
    </ul>
  );
}

interface PickFromProps {
  list: ApiPullRequestComments;
  picked: ReadonlySet<string>;
  changed: ReadonlySet<string>;
  disabled: boolean;
  onPick: (id: string, picked: boolean) => void;
}

export function PickFrom({ list: { comments, incomplete }, picked, changed, disabled, onPick }: PickFromProps) {
  if (comments.length === 0) return <p className="text-body text-text-muted">{incomplete ? "No comments could be read." : "No comments."}</p>;

  const chars = comments.reduce((sum, { id, text }) => (picked.has(id) ? sum + text.length : sum), 0);
  const noRoomFor = ({ id, text }: ApiPullRequestComment) => !picked.has(id) && (picked.size >= MAX_PICKED || chars + text.length > MAX_PICKED_CHARS);
  const unpicked = comments.filter(({ id, tooLong }) => !tooLong && !picked.has(id));
  const full = unpicked.length > 0 && unpicked.every(noRoomFor);
  return (
    <fieldset className="flex min-w-0 flex-col gap-2" disabled={disabled}>
      <legend className="sr-only">Comments on the Pull Request</legend>
      <ul className={`${LIST} max-h-96`} data-testid="pick-comments">
        {comments.map((comment) => (
          <Comment
            key={comment.id}
            comment={comment}
            // Picked means read: what is sent is never folded away
            whole={comment.tooLong ? "never" : picked.has(comment.id) ? "always" : undefined}
            tags={
              <>
                {changed.has(comment.id) && <Tag className="text-warning">Changed</Tag>}
                {comment.tooLong && <Tag>Too Long to Pick</Tag>}
              </>
            }
          >
            {(ids) => (
              <Checkbox
                className="mt-0.5"
                checked={picked.has(comment.id)}
                disabled={comment.tooLong || noRoomFor(comment)}
                aria-labelledby={ids.name}
                aria-describedby={ids.text}
                onChange={(event) => onPick(comment.id, event.target.checked)}
              />
            )}
          </Comment>
        ))}
      </ul>
      {full && <p className="text-meta text-text-muted">No more can be picked.</p>}
      {incomplete && <p className="text-meta text-text-muted">Some comments are only on GitHub.</p>}
    </fieldset>
  );
}
