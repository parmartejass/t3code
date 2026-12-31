import { defineRule, type ESTree } from "@oxlint/plugins";

// Tailwind's built-in loops repaint on every display frame, including off-screen
// and in hidden tabs. Spinner pauses its spin when unseen, and the stepped
// animate-status-* loops draw a few frames per cycle instead of one per vsync.
const PER_FRAME_LOOP = /^animate-(?:spin|pulse|ping|bounce)$/u;

const utilityOf = (token: string) => {
  let depth = 0;
  let start = 0;
  for (let index = 0; index < token.length; index++) {
    const character = token[index];
    if (character === "[" || character === "(") depth++;
    else if (character === "]" || character === ")") depth--;
    else if (character === ":" && depth === 0) start = index + 1;
  }
  return token.slice(start).replace(/^!|!$/gu, "");
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow Tailwind animation loops that repaint every frame; use Spinner or the stepped animate-status-* loops.",
    },
  },
  create(context) {
    const check = (node: ESTree.Node, text: string) => {
      const loop = text
        .split(/\s+/u)
        .map(utilityOf)
        .find((utility) => PER_FRAME_LOOP.test(utility));
      if (!loop) return;
      context.report({
        node,
        message: `${loop} repaints every frame, even off-screen. Use Spinner from components/ui/spinner for a spin, or animate-status-pulse / animate-status-ping.`,
      });
    };
    return {
      Literal(node) {
        if (typeof node.value === "string") check(node, node.value);
      },
      TemplateElement(node) {
        check(node, node.value.cooked ?? node.value.raw);
      },
    };
  },
});
