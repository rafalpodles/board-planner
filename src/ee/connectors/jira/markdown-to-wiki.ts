// Copyright (c) 2026 Rafał Podleś. Licensed under the Board Planner Enterprise Edition Licence, see src/ee/LICENSE.
const CODE_OR_LINK = /(`+)(.+?)\1|(!?)\[([^\]]*)\]\(([^\s)]+)(?:\s+"[^"]*")?\)|<(https?:\/\/[^>\s]+)>/g;
const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** Jira's own markup for what its v2 API stores as text; the way back is `jiraWikiToMarkdown` */
export function markdownToJiraWiki(markdown: string): string {
  const out: string[] = [];
  const depths: { indent: number; marker: string }[] = [];
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  let fence: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const ticks = /^\s*(`{3,}|~{3,})\s*([\w+#-]*)/.exec(raw);
    if (fence) {
      if (ticks && ticks[1].startsWith(fence) && !ticks[2]) {
        out.push("{code}");
        fence = null;
      } else out.push(raw.replaceAll("{code}", "{ code }"));
      continue;
    }
    if (ticks) {
      fence = ticks[1];
      out.push(ticks[2] ? `{code:${ticks[2]}}` : "{code}");
      continue;
    }

    const item = LIST_ITEM.exec(raw);
    if (item) {
      const indent = item[1].replaceAll("\t", "    ").length;
      while (depths.length > 0 && depths[depths.length - 1].indent >= indent) depths.pop();
      depths.push({ indent, marker: /^\d/.test(item[2]) ? "#" : "*" });
      out.push(`${depths.map(({ marker }) => marker).join("")} ${inline(item[3])}`);
      continue;
    }
    if (raw.trim() && !/^\s/.test(raw)) depths.length = 0;

    const heading = /^(#{1,6})\s+(.*?)\s*#*$/.exec(raw);
    const quote = /^>\s?(.*)$/.exec(raw);
    if (heading) out.push(`h${heading[1].length}. ${inline(heading[2])}`);
    else if (quote) out.push(quote[1].trim() ? `bq. ${inline(quote[1])}` : "");
    else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(raw)) out.push("----");
    else if (raw.includes("|") && lines[i + 1]?.includes("|") && TABLE_RULE.test(lines[i + 1])) {
      out.push(row(raw, "||"));
      i += 1;
      while (lines[i + 1]?.trim().startsWith("|")) out.push(row(lines[++i], "|"));
    } else out.push(inline(raw));
  }
  if (fence) out.push("{code}");
  return out.join("\n");
}

function row(raw: string, edge: string): string {
  const cells = raw.trim().replace(/^\||\|$/g, "").split("|");
  return `${edge}${cells.map((cell) => inline(cell.trim()) || " ").join(edge)}${edge}`;
}

function inline(text: string): string {
  let out = "";
  let from = 0;
  for (const match of text.matchAll(CODE_OR_LINK)) {
    const [whole, , code, , label, target, address] = match;
    out += words(text.slice(from, match.index));
    if (code !== undefined) out += `{{${code.replace(/[{}]/g, "\\$&")}}}`;
    else if (address) out += address;
    else out += label ? `[${label.replace(/[|\]]/g, " ")}|${target}]` : `[${target}]`;
    from = match.index + whole.length;
  }
  return out + words(text.slice(from));
}

// A brace opens a macro and a bracket a link, so both are escaped; \u0001 keeps bold apart from italics
function words(text: string): string {
  return text
    .replace(/[{}[\]]/g, "\\$&")
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "\u0001$2\u0001")
    .replace(/(^|[^\w*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\w*])/g, "$1_$2_")
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "-$1-")
    .replaceAll("\u0001", "*");
}
