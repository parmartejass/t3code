import { assert, describe } from "@effect/vitest";

import { createOxlintRuleHarness } from "../test/utils.ts";

const rule = createOxlintRuleHarness("t3code/no-per-frame-animation", {
  filename: "fixture.tsx",
});

describe("t3code/no-per-frame-animation", () => {
  rule.valid(
    "allows the visibility-gated spin and stepped loops",
    `const el = <span className="motion-safe:visible-animate-spin motion-safe:animate-status-pulse animate-skeleton animate-none" />;`,
  );

  rule.valid("allows prose that mentions a loop", `const label = "Spinning animate-spinner";`);

  rule.invalid(
    "reports a raw spin in className",
    `const el = <LoaderCircleIcon className="size-3 animate-spin" />;`,
    (output) => {
      assert.match(output, /animate-spin repaints every frame/);
      assert.match(output, /Spinner from components\/ui\/spinner/);
    },
  );

  rule.invalid(
    "reports a loop behind variants in a class composer",
    `const classes = cn("size-3", busy && "motion-safe:animate-pulse");`,
  );

  rule.invalid(
    "reports a loop in a template literal",
    "const classes = `absolute ${tone} animate-ping`;",
  );
});
