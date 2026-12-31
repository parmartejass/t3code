import type { Root, RootContent } from "mdast";
import remarkParse from "remark-parse";
import { unified, type PluggableList, type Processor } from "unified";

/**
 * Heading ids are unique across a message. A block's headings continue the ids
 * that the blocks before it assigned.
 */
export interface HeadingIdScope {
  readonly before: HeadingIdScope | undefined;
  readonly assigned: Set<string>;
}

export function headingIdsBefore(scope: HeadingIdScope | undefined): Set<string> {
  const taken = new Set<string>();
  for (let current = scope?.before; current; current = current.before) {
    for (const id of current.assigned) taken.add(id);
  }
  return taken;
}

export interface MarkdownBlock {
  /** Offset of the block in the message; the key that keeps its rendered element. */
  readonly start: number;
  readonly text: string;
  readonly headingIds: HeadingIdScope;
}

// Definitions resolve references anywhere in the document, and raw HTML is
// parsed as one stream that can wrap later blocks, so either needs the whole
// message rendered as one document.
function needsWholeDocument(node: Root | RootContent): boolean {
  return (
    node.type === "definition" ||
    node.type === "footnoteDefinition" ||
    node.type === "html" ||
    ("children" in node && node.children.some(needsWholeDocument))
  );
}

// remark-math reads a `$$` line with no closing line yet as paragraph text, so a
// later closing line turns the blocks from it on into display math. Nothing from
// such a block on is frozen.
const DISPLAY_MATH_FENCE = /(?:^|\n)[ \t>*+\-\d.)]*\$\$/;

/**
 * Where the open part of `source` starts: the start of the line of the latest
 * top-level block that has closed every block before it for good, or 0.
 */
function latestBoundary(children: ReadonlyArray<RootContent>, source: string): number {
  let limit = children.length - 1;
  for (let index = 0; index < limit; index += 1) {
    const child = children[index]!;
    const text = source.slice(child.position?.start.offset, child.position?.end.offset);
    if (child.type !== "math" && child.type !== "code" && DISPLAY_MATH_FENCE.test(text)) {
      limit = index;
    }
  }
  for (let index = limit; index > 0; index -= 1) {
    const opening = children[index]!;
    const start = opening.position?.start.offset;
    const previousEnd = children[index - 1]!.position?.end.offset;
    if (start === undefined || previousEnd === undefined) continue;
    // The block's line keeps its indentation, which decides the block's columns.
    const cut = source.lastIndexOf("\n", start - 1) + 1;
    // A line still being written can start a block and lose it on its next
    // character (`#` before `#a`), rejoining the block above, so a block only
    // closes the ones before it once the lines that decide it are complete: its
    // first, and for a table also its delimiter row.
    const firstLineEnd = source.indexOf("\n", cut);
    const decided =
      firstLineEnd !== -1 && (opening.type !== "table" || source.includes("\n", firstLineEnd + 1));
    // Without a blank line between them, how a line parses can depend on the
    // block above it (whether it may interrupt a paragraph, a lazy line, a tab's
    // column), so blocks only split where a blank line closes everything above.
    const separated = /\n[ \t]*\n/.test(source.slice(previousEnd, cut));
    if (decided && separated) return cut;
  }
  return 0;
}

/**
 * Splits a streaming message into blocks that render apart. CommonMark closes a
 * top-level block for good once the next one has started (latestBoundary holds
 * the exceptions), so the blocks before that point are frozen: each renders once
 * and is never parsed again, and an update parses and renders only the open
 * rest. Rendered side by side, the blocks produce the document the whole message
 * would.
 */
export function createStreamingMarkdownBlocks() {
  const wholeScope: HeadingIdScope = { before: undefined, assigned: new Set() };
  let processor: Processor<Root> | undefined;
  let syntax: PluggableList | undefined;
  let frozen: ReadonlyArray<MarkdownBlock> = [];
  let frozenText = "";
  let tailScope = wholeScope;
  let wholeDocument = false;

  const reset = () => {
    frozen = [];
    frozenText = "";
    tailScope = wholeScope;
    wholeDocument = false;
  };

  return (
    text: string,
    remarkPlugins: PluggableList,
    split: boolean,
  ): ReadonlyArray<MarkdownBlock> => {
    if (!split) return [{ start: 0, text, headingIds: wholeScope }];
    if (remarkPlugins !== syntax) {
      syntax = remarkPlugins;
      processor = unified().use(remarkParse).use(remarkPlugins).freeze() as Processor<Root>;
      reset();
    }
    if (!text.startsWith(frozenText)) reset();
    // A streamed CR can become half of a CRLF, and a parser strips a BOM that
    // starts a block, so those messages render whole.
    if (wholeDocument || text.includes("\r") || text.includes("\uFEFF")) {
      return [{ start: 0, text, headingIds: wholeScope }];
    }

    let tail = text.slice(frozenText.length);
    const tree = processor!.parse(tail);
    if (needsWholeDocument(tree)) {
      reset();
      wholeDocument = true;
      return [{ start: 0, text, headingIds: wholeScope }];
    }
    const cut = latestBoundary(tree.children, tail);
    if (cut > 0) {
      const block: MarkdownBlock = {
        start: frozenText.length,
        text: tail.slice(0, cut),
        headingIds: { before: frozen.at(-1)?.headingIds, assigned: new Set() },
      };
      frozen = [...frozen, block];
      frozenText += block.text;
      tail = tail.slice(cut);
      tailScope = { before: block.headingIds, assigned: new Set() };
    }
    return [...frozen, { start: frozenText.length, text: tail, headingIds: tailScope }];
  };
}
