"use client";

import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Component, useEffect, useMemo, type ReactNode } from "react";
import { remarkTaskReferences, type ReferenceScope } from "@/lib/task-references";
import { useOpenTask } from "@/hooks/use-open-task";
import { isTaskPath } from "@/lib/urls";
import { remarkMentions, type MentionablePerson } from "@/lib/remark-mentions";
import { tooCostlyToParse } from "@/lib/markdown-cost";
import { remarkHeadingsFrom, remarkSpellOutLinks } from "@/lib/plan-markdown";
import { listenForPillCopies } from "@/lib/mention-copy";

// "//evil.example" is a protocol-relative URL and "/\\evil.example" is folded into one by some
// parsers — both start with a slash and both leave the origin. Same check safeNextPath makes,
// and getting it wrong here means an off-site anchor rendered without rel="noopener" (BP-306).
function isInternalHref(href: string | undefined): href is string {
  if (typeof href !== "string" || !href.startsWith("/")) return false;
  if (href.startsWith("//") || href.includes("\\")) return false;
  return true;
}

function TaskLink({ href, children }: { href: string; children: React.ReactNode }) {
  const openTask = useOpenTask();
  return (
    <a
      href={href}
      className="text-primary hover:underline"
      onClick={(event) => {
        const modified = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey;
        if (event.defaultPrevented || event.button !== 0 || modified) return;
        event.preventDefault();
        openTask(href);
      }}
    >
      {children}
    </a>
  );
}

const components = {
  // `node` is react-markdown's mdast node and must not be spread onto an element; the rest is
  // dropped with it because nothing else here needs forwarding.
  a: ({ href, children }: React.AnchorHTMLAttributes<HTMLAnchorElement>) =>
    isInternalHref(href) ? (
      isTaskPath(href) ? (
        <TaskLink href={href}>{children}</TaskLink>
      ) : (
        <a href={href} className="text-primary hover:underline">
          {children}
        </a>
      )
    ) : (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ),
  code: ({ children, className }: React.HTMLAttributes<HTMLElement>) => (
    <code className={className ? `md-code ${className}` : "md-code"}>{children}</code>
  ),
  img: ({ src, alt, ...props }: React.ImgHTMLAttributes<HTMLImageElement>) => (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt={alt || ""}
      {...props}
      className="rounded-lg max-w-full h-auto border border-border"
      loading="lazy"
    />
  ),
};

const RAW_TEXT = "whitespace-pre-wrap [overflow-wrap:anywhere]";

function RawText({ children, inline }: { children: string; inline: boolean }) {
  if (inline) {
    return (
      <span data-markdown="raw" className={RAW_TEXT}>
        {children}
      </span>
    );
  }
  return (
    <div>
      <p data-markdown="note" className="mb-1 text-xs text-text-muted">
        Shown as plain text: too long or too complex to format.
      </p>
      <div data-markdown="raw" className={RAW_TEXT}>
        {children}
      </div>
    </div>
  );
}

// react-markdown parses while it renders, so a body the parser throws on takes down the tree it sits
// in (BP-1107)
class RawTextOnError extends Component<
  { source: string; fallback: ReactNode; children: ReactNode },
  { failed: boolean; source: string }
> {
  state = { failed: false, source: this.props.source };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  static getDerivedStateFromProps(
    props: { source: string },
    state: { failed: boolean; source: string }
  ) {
    return props.source === state.source ? null : { failed: false, source: props.source };
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export function MarkdownContent({
  children,
  // The people a `@username` may name here; each one renders as a pill and anyone else as text
  mentions,
  // Whose mentions are drawn as the reader's own
  reader,
  // One line inside a row of other things — an acceptance criterion next to its checkbox — where a
  // block-level paragraph would break the row onto its own line
  inline = false,
  // A worker's comment: what it quotes stands in code blocks, which cost the parser nothing
  quotesInBlocks = false,
  // The board this content belongs to. Without it a key stays plain text rather than becoming a
  // link to whichever project happens to share the prefix.
  scope,
  // For words nobody has vouched for: a link says where it goes instead of taking the reader there
  spellOutLinks = false,
  // The level of the highest heading, where the text stands under headings of the page
  headingsFrom,
}: {
  children: string;
  mentions?: readonly MentionablePerson[];
  reader?: string;
  inline?: boolean;
  quotesInBlocks?: boolean;
  scope?: ReferenceScope | null;
  spellOutLinks?: boolean;
  headingsFrom?: number;
}) {
  // Keyed on the values, not on the object: a parent building the scope inline would otherwise
  // rebuild the plugin — and re-parse the markdown — on every render it happens to do
  const key = scope?.key ?? "";
  const former = (scope?.formerKeys ?? []).join(",");
  const drawsPills = Boolean(mentions?.length);
  useEffect(() => (drawsPills ? listenForPillCopies() : undefined), [drawsPills]);
  const plugins = useMemo(
    () => [
      remarkGfm,
      ...(spellOutLinks ? [remarkSpellOutLinks] : []),
      ...(headingsFrom ? [remarkHeadingsFrom(headingsFrom)] : []),
      ...(key ? [remarkTaskReferences({ key, formerKeys: former ? former.split(",") : [] })] : []),
      ...(mentions?.length ? [remarkMentions(mentions, reader)] : []),
    ],
    [key, former, mentions, reader, spellOutLinks, headingsFrom]
  );

  const body = typeof children === "string" ? children : "";
  const raw = useMemo(() => tooCostlyToParse(body, { quotesInBlocks }), [body, quotesInBlocks]);
  if (raw) return <RawText inline={inline}>{body}</RawText>;

  return (
    <RawTextOnError source={body} fallback={<RawText inline={inline}>{body}</RawText>}>
      <Markdown
        remarkPlugins={plugins}
        components={inline ? { ...components, p: ({ children: c }) => <>{c}</> } : components}
      >
        {body}
      </Markdown>
    </RawTextOnError>
  );
}
