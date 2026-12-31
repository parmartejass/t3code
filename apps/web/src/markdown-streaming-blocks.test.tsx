import {
  CHAT_MARKDOWN_REHYPE_PLUGINS,
  CHAT_MARKDOWN_REMARK_PLUGINS,
} from "@t3tools/shared/markdownPipeline";
import { Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkMath from "remark-math";
import type { PluggableList } from "unified";
import { describe, expect, it } from "vite-plus/test";

import { rehypeHeadingIds } from "./components/chat/markdownFragments";
import { createStreamingMarkdownBlocks, type HeadingIdScope } from "./markdown-streaming-blocks";

const MATH_PLUGINS: PluggableList = [
  [remarkMath, { singleDollarTextMath: true }],
  ...CHAT_MARKDOWN_REMARK_PLUGINS,
];

function renderMarkdown(text: string, remarkPlugins: PluggableList, scope?: HeadingIdScope) {
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={[...CHAT_MARKDOWN_REHYPE_PLUGINS, [rehypeHeadingIds, { scope }]]}
    >
      {text}
    </ReactMarkdown>
  );
}

// As ChatMarkdown renders them: blocks side by side, a line feed between.
function renderBlocks(
  blocks: ReturnType<ReturnType<typeof createStreamingMarkdownBlocks>>,
  remarkPlugins: PluggableList,
) {
  return renderToStaticMarkup(
    <>
      {blocks.map((block, index) => (
        <Fragment key={block.start}>
          {index > 0 ? "\n" : null}
          {renderMarkdown(block.text, remarkPlugins, block.headingIds)}
        </Fragment>
      ))}
    </>,
  );
}

function expectStreamsLikeTheWholeDocument(
  document: string,
  remarkPlugins = CHAT_MARKDOWN_REMARK_PLUGINS,
) {
  const blocks = createStreamingMarkdownBlocks();
  for (let end = 0; end <= document.length; end += 1) {
    const text = document.slice(0, end);
    const split = blocks(text, remarkPlugins, true);
    expect(split.map((block) => block.text).join(""), `prefix ${end}`).toBe(text);
    expect(renderBlocks(split, remarkPlugins), `prefix ${end} of ${JSON.stringify(document)}`).toBe(
      renderToStaticMarkup(renderMarkdown(text, remarkPlugins)),
    );
  }
  return blocks;
}

const reply = [
  "## Changes in `apps/server/src/ws.ts`\n\n",
  "The stream reads [the docs](https://example.com/docs) and `src/hash.ts:12`; **bold** and *em*.\n\n",
  "- first item\n- second with `code`\n\n  continued\n- third\n\n",
  "```ts\nconst values = [1, 2];\n\nfunction f() {}\n```\n\n",
  "1. one\n2. two\n\n",
  "> [!NOTE]\n> an alert\n\n",
  "| a | b |\n|---|---|\n| 1 | 2 |\n\n",
  "## Changes in `apps/server/src/ws.ts`\n\nAgain the same heading.\n\n",
  "Setext heading\n---\n\n",
  "- [ ] task\n- [x] done\n\n",
  "    indented code\n\n",
  "***\n\nlast paragraph with trailing words",
].join("");

describe("streaming markdown blocks", () => {
  it("renders every prefix of a reply as the whole document would", () => {
    const blocks = expectStreamsLikeTheWholeDocument(reply);
    expect(blocks(reply, CHAT_MARKDOWN_REMARK_PLUGINS, true).length).toBeGreaterThan(5);
  });

  it("numbers repeated headings across blocks", () => {
    expectStreamsLikeTheWholeDocument("# Same\n\ntext\n\n# Same\n\n# Same 1\n\n# Same\n");
  });

  it("keeps math blocks whole while they stream", () => {
    expectStreamsLikeTheWholeDocument(
      "Before $x$ inline.\n\n$$\na + b\n\n= c\n$$\n\nafter",
      MATH_PLUGINS,
    );
  });

  it.each([
    ["a definition after its reference", "[ref] is used first\n\nmore text\n\n[ref]: /later"],
    ["a footnote", "a[^x]\n\nmiddle\n\n[^x]: note"],
    ["raw HTML that wraps later blocks", "intro\n\n<details>\n\n**inside**\n\n</details>\n\nend"],
    ["inline raw HTML", "a <kbd>Ctrl</kbd> b\n\nnext"],
  ])("renders the whole document once it holds %s", (_, document) => {
    expectStreamsLikeTheWholeDocument(document);
  });

  it.each([
    "- first\n\n  continued\n\n- next\n",
    "> quoted\n>\n> ```js\n> abc\n> ```\n\nend",
    "a\n===\n\nb\n---\n",
    "```\nunclosed\n\nstill code\n\n",
    "text <https://example.com> *bold*",
    "a | b\n--|--\na | b\nlazy row\n\nafter",
    "\n\n\tcode\n\nmore",
  ])("streams %j as the whole document", (document) => {
    expectStreamsLikeTheWholeDocument(document);
  });

  it("streams random mixes of block syntax as the whole document", () => {
    const pieces = [
      "para one\n",
      "\n",
      "# Heading\n",
      "Same\n===\n",
      "- item\n",
      "  - nested\n",
      "1) ordered\n",
      "> quote\n",
      "lazy line\n",
      "```\n",
      "~~~js\n",
      "$$\n",
      "x $y$ z $$w$$\n",
      "| a | b |\n",
      "|---|---|\n",
      "***\n",
      "    indented\n",
      "*em\n",
      "words*\n",
      "`code\n",
      "span`\n",
      "<b>\n",
      "[ref]\n",
      "[ref]: /x\n",
      "::artifact-template{kind=document}\n",
      "- [ ] task\n",
      "---\n",
      "<!-- c -->\n",
      "   ```\n",
      "> - q\n",
      "2. b\n",
      "\t- tab\n",
      "   # h\n",
      "* * *\n",
      "| x |\n",
      ">\n",
      "  continued\n",
      "x\n",
      "[^n]\n",
      "$$\na\n$$\n",
      "- a\n\n  b\n",
      "> ```\n",
      "~~~\n",
      "1. one\n",
      "      code\n",
      "**bold\n",
      "text**\n",
    ];
    let seed = 7;
    const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    for (let trial = 0; trial < 120; trial += 1) {
      let document = "";
      const count = 3 + Math.floor(next() * 9);
      for (let piece = 0; piece < count; piece += 1) {
        document += pieces[Math.floor(next() * pieces.length)];
      }
      expectStreamsLikeTheWholeDocument(
        document,
        trial % 2 === 0 ? CHAT_MARKDOWN_REMARK_PLUGINS : MATH_PLUGINS,
      );
    }
  });

  it("renders whole documents with carriage returns or a byte-order mark", () => {
    const blocks = createStreamingMarkdownBlocks();
    for (const text of ["a\r\n\r\nb\r\n\r\nc", "\uFEFFa\n\nb\n\nc"]) {
      expect(blocks(text, CHAT_MARKDOWN_REMARK_PLUGINS, true)).toHaveLength(1);
    }
  });

  it("starts over when the text is replaced", () => {
    const blocks = createStreamingMarkdownBlocks();
    expect(blocks("one\n\ntwo\n\nthree\n", CHAT_MARKDOWN_REMARK_PLUGINS, true).length).toBe(2);
    const replaced = blocks("other\n\nwords\n", CHAT_MARKDOWN_REMARK_PLUGINS, true);
    expect(replaced.map((block) => block.text)).toEqual(["other\n\n", "words\n"]);
  });
});
