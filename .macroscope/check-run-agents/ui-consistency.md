---
title: UI Consistency
model: gpt-6-sol
effort: max
input: incremental
tools:
  - browse_code
  - modify_pr
include:
  - "apps/web/src/**/*.tsx"
  - "apps/web/src/**/*.css"
exclude:
  - "apps/web/src/**/*.test.tsx"
requires:
  - Check
maxBudgetPerRun: 2
maxBudgetPerPR: 10
conclusion: neutral
---

# UI consistency review

This is a styling guard for `apps/web`, not a general review. The rules are the Primitives, Styles, and Composition sections of `docs/internals/web-ui.md` and the `components/ui` rule under Taste in `AGENTS.md`; read them before reviewing. Review only the changed lines in the diff. Do not build the project, inspect emitted CSS, trace selector consumers across the codebase, or ask for screenshots. If the diff does not make a violation obvious, there is no finding.

## Reporting

Report only violations introduced by changed lines. Post each as a brief inline comment on the relevant line: name the rule, name the primitive or location the code should use instead, and stop. Do not comment on class ordering, aesthetic preference, or untouched legacy code, and do not demand cleanup outside the PR's scope.

When there are no findings, make the entire final response exactly `All clear` on one line with nothing else.
