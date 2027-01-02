import type { Heading, Link, Nodes, PhrasingContent, Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { tooCostlyToParse } from "@/lib/markdown-cost";

// The page does not print a block's language, so only a name that says nothing else may go unseen
const LANGUAGES = new Set(
  (
    "bash bat c cc clojure cmake cmd cpp cs csharp css csv dart diff docker dockerfile dotenv elixir env erlang go gql gradle graphql groovy " +
    "h haskell hcl hpp html http ini java javascript js json json5 jsonc jsx kotlin kt less lua make makefile markdown md mdx mermaid mjs mongodb " +
    "nginx objc objective-c perl php plaintext powershell prisma properties proto protobuf ps1 py python r rb rs ruby rust sass scala scss sh shell " +
    "sql svelte svg swift terraform text tf toml ts tsx txt typescript vue xml yaml yml zsh"
  ).split(" ")
);

function textIn(node: Nodes): string {
  if ("value" in node) return node.value;
  return "children" in node ? (node.children as Nodes[]).map(textIn).join("") : "";
}

const childrenOf = (node: Nodes): Nodes[] => ("children" in node ? (node.children as Nodes[]) : []);

function keepsToItself(node: Nodes): boolean {
  switch (node.type) {
    case "definition":
    case "image":
    case "imageReference":
    // Shown under a number of its own, and not at all where only another footnote names it
    case "footnoteDefinition":
      return true;
    case "link":
      return !!node.title;
    case "code":
      return !!node.meta || (!!node.lang && !LANGUAGES.has(node.lang.toLowerCase()));
    case "table":
      return node.children.some((row) => row.children.length > (node.align?.length ?? 0));
    default:
      return false;
  }
}

/**
 * Whether Markdown would leave a part of this unseen: an address nothing refers to, a picture's words, a
 * table's surplus cell. What a person approves reaches the next run whole, so they have to see it whole.
 */
export function formattingHidesText(markdown: string): boolean {
  if (tooCostlyToParse(markdown)) return false;
  let tree: Root;
  try {
    tree = unified().use(remarkParse).use(remarkGfm).parse(markdown);
  } catch {
    return true;
  }
  const nodes: Nodes[] = [tree];
  for (const node of nodes) nodes.push(...childrenOf(node));
  return nodes.some(keepsToItself);
}

// The parser itself puts these in front of an address written bare
const saysItsAddress = (link: Link) => ["", "mailto:", "http://"].some((scheme) => link.url === `${scheme}${textIn(link)}`);

/** A link whose words are not its address becomes both, as text. */
export function remarkSpellOutLinks() {
  return (tree: Root) => {
    const nodes: Nodes[] = [tree];
    for (const node of nodes) {
      if (!("children" in node)) continue;
      const children = node.children as Nodes[];
      for (let at = 0; at < children.length; at++) {
        const child = children[at];
        if (child.type !== "link" || saysItsAddress(child)) continue;
        const spelt: PhrasingContent[] = [...child.children, { type: "text", value: ` (${child.url})` }];
        children.splice(at, 1, ...spelt);
        at += spelt.length - 1;
      }
      nodes.push(...children);
    }
  };
}

/** Moves every heading by the same number of levels, so that the highest one gets `level`. */
export const remarkHeadingsFrom = (level: number) => () => (tree: Root) => {
  const nodes: Nodes[] = [tree];
  for (const node of nodes) nodes.push(...childrenOf(node));
  const headings = nodes.filter((node): node is Heading => node.type === "heading");
  const down = level - Math.min(...headings.map(({ depth }) => depth));
  for (const heading of headings) heading.depth = Math.min(6, heading.depth + down) as Heading["depth"];
};
