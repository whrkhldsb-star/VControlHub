"use client";

import type React from "react";

import { AiCopyButton, type AiCopyLabels } from "./ai-copy-button";

/** Primitive props let memoized transcript rows retain their Markdown when just a card or another row changes. */
export function renderMessageMarkdown({ content, ...copy }: { content: string } & AiCopyLabels) {
  return renderContent(content, { copy });
}

/** Only allow safe navigable schemes for markdown links (blocks javascript:/data: XSS). */
export function safeMarkdownHref(raw: string): string | null {
  const href = raw.trim();
  if (!href) return null;
  // Protocol-relative or absolute with scheme
  try {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href)) {
      const u = new URL(href);
      if (u.protocol === "http:" || u.protocol === "https:" || u.protocol === "mailto:") {
        return u.toString();
      }
      return null;
    }
  } catch {
    return null;
  }
  // Relative paths / fragments / query — keep as-is if no scheme smuggling
  if (href.startsWith("//")) return null;
  if (href.startsWith("/") || href.startsWith("#") || href.startsWith("?")) return href;
  // Bare domains without scheme — treat as https
  if (/^[\w.-]+\.[a-zA-Z]{2,}([/:?#].*)?$/.test(href)) {
    try {
      return new URL(`https://${href}`).toString();
    } catch {
      return null;
    }
  }
  return null;
}

/* ── Render inline markdown (bold, italic, code, links, strikethrough) ─ */
export const renderInline = (text: string): React.ReactNode[] => {
  // Split by inline code first, then process formatting in non-code parts
  const codeParts = text.split(/(`[^`]+`)/g);
  const result: React.ReactNode[] = [];
  codeParts.forEach((cp, ci) => {
    if (cp.startsWith("`") && cp.endsWith("`")) {
      result.push(
        <code key={`c-${ci}`} className="bg-[var(--input-bg)] px-1.5 py-0.5 rounded text-[var(--color-action-text)] text-xs">
          {cp.slice(1, -1)}
        </code>
      );
      return;
    }
    // Process formatting: **bold**, *italic*, ~~strike~~, [link](url)
    // A new '[' starts another candidate; never rescan the remaining paragraph
    // from every unmatched opener while a reply is streaming.
    const tokens = /\*\*[^*]+\*\*|\*[^*]+\*|~~[^~]+~~|\[[^\[\]]+\]\(/g;
    const lastParen = cp.lastIndexOf(")");
    const fmtParts: string[] = [];
    let end = 0;
    for (let match; (match = tokens.exec(cp));) {
      if (match[0].startsWith("[")) {
        if (tokens.lastIndex >= lastParen) continue;
        const close = cp.indexOf(")", tokens.lastIndex);
        if (close === tokens.lastIndex) continue;
        tokens.lastIndex = close + 1;
      }
      fmtParts.push(cp.slice(end, match.index), cp.slice(match.index, tokens.lastIndex));
      end = tokens.lastIndex;
    }
    fmtParts.push(cp.slice(end));
    fmtParts.forEach((fp, fi) => {
      if (fp.startsWith("**") && fp.endsWith("**")) {
        result.push(<strong key={`b-${ci}-${fi}`}>{fp.slice(2, -2)}</strong>);
      } else if (fp.startsWith("*") && fp.endsWith("*") && !fp.startsWith("**")) {
        result.push(<em key={`i-${ci}-${fi}`}>{fp.slice(1, -1)}</em>);
      } else if (fp.startsWith("~~") && fp.endsWith("~~")) {
        result.push(<s key={`s-${ci}-${fi}`}>{fp.slice(2, -2)}</s>);
      } else if (fp.startsWith("[") && fp.endsWith(")")) {
        const linkMatch = fp.match(/^\[([^\[\]]+)\]\(([^)]+)\)$/);
        if (linkMatch) {
          const safe = safeMarkdownHref(linkMatch[2] ?? "");
          if (safe) {
            result.push(
              <a key={`a-${ci}-${fi}`} href={safe} target="_blank" rel="noopener noreferrer"
                className="text-[var(--color-action-text)] hover:text-[var(--color-action-text)] underline decoration-[var(--color-action)]/30">
                {linkMatch[1]}
              </a>
            );
          } else {
            result.push(<span key={`t-${ci}-${fi}`}>{linkMatch[1]}</span>);
          }
        } else {
          result.push(<span key={`t-${ci}-${fi}`}>{fp}</span>);
        }
      } else {
        result.push(<span key={`t-${ci}-${fi}`}>{fp}</span>);
      }
    });
  });
  return result;
};

/* ── Render Message Content (full markdown: headings, lists, links, code, tables) ─ */
const COPY_LABELS: AiCopyLabels = { label: "Copy", copiedLabel: "Copied", failedLabel: "Could not copy" };

function extractCodeBlocks(content: string) {
  // 1. Extract fenced code blocks first (they must not be processed). A placeholder is only recognised alone on a
  // line, so it is put on one: a fence indented under a list item ("1. Install:\n   ```bash ... ```") or following
  // text on its line used to leave "CODE0" in the page and the code out of it. The indent the fence has is taken off
  // the code lines, and the text on either side of the fence is a line of its own.
  // NUL is the placeholder's frame: text carrying its own (an attached file can) must not be able to forge one.
  const source = content.replaceAll("\x00", "");
  const codeBlocks: string[] = [];
  const withoutCode = source.replace(/```[\s\S]*?```/g, (m, offset: number) => {
    const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
    const before = source.slice(lineStart, offset);
    const indent = /^[ \t]+$/.test(before) ? before : "";
    codeBlocks.push(indent ? m.split("\n").map((codeLine, n) => (n > 0 && codeLine.startsWith(indent) ? codeLine.slice(indent.length) : codeLine)).join("\n") : m);
    return `\n\x00CODE${codeBlocks.length - 1}\x00\n`;
  });
  return { withoutCode, codeBlocks };
}

export const renderContent = (content: string, options?: { copy?: AiCopyLabels }) => {
  const copy = options?.copy ?? COPY_LABELS;
  const { withoutCode, codeBlocks } = extractCodeBlocks(content);

  // 2. Split into lines for block-level processing
  const lines = withoutCode.split("\n");
  const elements: React.ReactNode[] = [];
  let i = 0;
  let listItems: string[] = [];
  let listType: "ul" | "ol" | null = null;
  // An ordered list goes on from the number it starts at, as Markdown does: a code block between two steps splits
  // the list, and the second half used to count from 1 again.
  let listStart = 1;
  let tableRows: string[][] = [];

  const flushList = () => {
    if (listItems.length > 0) {
      const Tag = listType === "ol" ? "ol" : "ul";
      elements.push(
        <Tag key={`list-${elements.length}`} {...(listType === "ol" && listStart > 1 ? { start: listStart } : {})} className={`ml-4 my-1.5 ${listType === "ol" ? "list-decimal" : "list-disc"} text-xs text-[var(--text-secondary)] space-y-0.5`}>
          {listItems.map((li, liIdx) => (
            <li key={liIdx}>{renderInline(li)}</li>
          ))}
        </Tag>
      );
      listItems = [];
      listType = null;
    }
  };

  const flushTable = () => {
    if (tableRows.length > 0) {
      elements.push(
        <div key={`tbl-${elements.length}`} className="my-2 overflow-x-auto">
          <table className="text-xs border-collapse w-full">
            <thead>
              <tr>
                {tableRows[0]?.map((cell, ci) => (
                  <th key={ci} className="border border-[var(--border)] px-2 py-1 text-left text-[var(--color-action-text)]/80 bg-[var(--input-bg)]">{renderInline(cell)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {tableRows.slice(1).map((row, ri) => (
                <tr key={ri}>
                  {row.map((cell, ci) => (
                    <td key={ci} className="border border-[var(--border)] px-2 py-1 text-[var(--text-secondary)]">{renderInline(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      tableRows = [];
    }
  };

  while (i < lines.length) {
    const line = lines[i]!;

    // Check for code block placeholder
    const codeMatch = line.match(/^\x00CODE(\d+)\x00$/);
    if (codeMatch) {
      flushList();
      flushTable();
      const block = codeBlocks[parseInt(codeMatch[1]!)];
      const body = (block ?? "").slice(3, -3);
      const blockLines = body.split("\n");
      // The first line is the language when it is one word ("```bash"); a fence on one line ("```ls -la```") is all code.
      const hasInfoLine = blockLines.length > 1 && /^[\w+#.-]*$/.test(blockLines[0]!.trim());
      const lang = hasInfoLine ? blockLines[0]!.trim() : "";
      const code = hasInfoLine ? blockLines.slice(1).join("\n") : body;
      elements.push(
        <div key={`cb-${elements.length}`} className="relative group/code bg-[color-mix(in_srgb,var(--surface-subtle)_85%,#000)] rounded-lg my-2 overflow-hidden">
          <div className="flex items-center justify-between px-3 py-1.5 border-b border-[var(--border)]/10">
            <span className="text-xs text-[var(--color-action-text)]/60 font-mono">{lang || "code"}</span>
            {/* Shown on hover from the sm width up; a keyboard's focus and an outcome to report show it too. */}
            <AiCopyButton text={code} {...copy} className="opacity-100 sm:opacity-0 sm:group-hover/code:opacity-100 sm:focus-visible:opacity-100 sm:data-[copy-outcome]:opacity-100" />
          </div>
          <pre className="p-3 overflow-x-auto text-xs leading-relaxed">
            <code>{code}</code>
          </pre>
        </div>
      );
      i++;
      continue;
    }

    // Headings: # ## ### etc.
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      flushList(); flushTable();
      const level = headingMatch[1]!.length;
      const sizes: Record<number, string> = {
        1: "text-base font-bold", 2: "text-sm font-bold", 3: "text-sm font-semibold",
        4: "text-xs font-semibold", 5: "text-xs font-medium", 6: "text-xs font-medium text-[var(--text-muted)]",
      };
      elements.push(
        <div key={`h-${elements.length}`} className={`${sizes[level] || "text-xs"} text-[var(--text-primary)] mt-3 mb-1`}>
          {renderInline(headingMatch[2]!)}
        </div>
      );
      i++;
      continue;
    }

    // Unordered list: - or * with space
    const ulMatch = line.match(/^[\s]*[-*]\s+(.+)$/);
    if (ulMatch) {
      flushTable();
      if (listType !== "ul") { flushList(); listType = "ul"; }
      listItems.push(ulMatch[1]!);
      i++;
      continue;
    }

    // Ordered list: 1. 2. etc.
    const olMatch = line.match(/^[\s]*(\d+)\.\s+(.+)$/);
    if (olMatch) {
      flushTable();
      if (listType !== "ol") { flushList(); listType = "ol"; listStart = Number(olMatch[1]); }
      listItems.push(olMatch[2]!);
      i++;
      continue;
    }

    // Table row: | cell | cell |
    const tableMatch = line.match(/^\|(.+)\|$/);
    if (tableMatch) {
      flushList();
      const cells = tableMatch[1]!.split("|").map(c => c.trim());
      // Skip separator row: |---|---|
      if (cells.every(c => /^[-:]+$/.test(c))) {
        i++;
        continue;
      }
      tableRows.push(cells);
      i++;
      continue;
    }

    // Horizontal rule: --- or ***
    if (/^[-*_]{3,}\s*$/.test(line.trim())) {
      flushList(); flushTable();
      elements.push(<hr key={`hr-${elements.length}`} className="border-[var(--border)] my-3" />);
      i++;
      continue;
    }

    // Blank line → paragraph break
    if (line.trim() === "") {
      flushList(); flushTable();
      i++;
      continue;
    }

    // Default: paragraph text
    flushList(); flushTable();
    // Collect consecutive text lines as one paragraph
    const paraLines: string[] = [];
    while (i < lines.length) {
      const l = lines[i]!;
      if (l.trim() === "" || l.match(/^\x00CODE/) || l.match(/^#{1,6}\s+.+$/) ||
        l.match(/^[\s]*[-*]\s+.+$/) || l.match(/^[\s]*\d+\.\s+.+$/) || l.match(/^\|(.+)\|$/)) break;
      paraLines.push(l);
      i++;
    }
    // Streaming markdown often ends on a half-written block marker such as
    // "1. ", "- ", or "# ". Always consume at least one line so an
    // incomplete token cannot trap the parser on the same index.
    if (paraLines.length === 0 && i < lines.length && lines[i]!.trim() !== "") {
      paraLines.push(lines[i]!);
      i++;
    }
    if (paraLines.length > 0) {
      elements.push(
        <p key={`p-${elements.length}`} className="my-1">
          {renderInline(paraLines.join("\n"))}
        </p>
      );
    }
  }

  flushList();
  flushTable();

  return elements;
};
