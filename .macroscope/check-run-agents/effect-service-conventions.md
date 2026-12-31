---
title: Effect Service Conventions
model: gpt-6-sol
effort: max
input: incremental
tools:
  - browse_code
  - modify_pr
include:
  - "apps/**/*.ts"
  - "packages/**/*.ts"
  - "infra/**/*.ts"
exclude:
  - "**/*.test.ts"
requires:
  - Check
maxBudgetPerRun: 5
maxBudgetPerPR: 25
conclusion: neutral
showToolCalls: true
---

# Effect service review

The rules are in `docs/internals/effect-services.md`. Read it in full before reviewing, and hold changed TypeScript to it when a pull request creates, moves, refactors, or consumes an Effect service, or adds server behavior.

Review only the lines the PR changed: older code in the same file that predates the rules is not a finding, and do not demand repository-wide cleanup. Do not ask for new tests for mechanical refactors or import-only changes.

## Reporting

Post each violation as a precise inline comment on the smallest relevant range and state the expected fix. A clear rule violation may fail the check; optional style preferences and untouched legacy code may not.

When there are no findings, make the entire final response exactly `All clear` on one line with nothing else.
