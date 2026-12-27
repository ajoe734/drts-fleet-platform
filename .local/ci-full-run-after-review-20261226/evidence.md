
## Round: fix 3 contract tests (VM, base 67b1089c61)
- Before: 12 fail (airport 5, hosted-chromium ci-integ 5, aggregate-conditions 2).
- After: ci-airport-prepare-phase-attribution 12/12, hosted-chromium ci-integ 20/20, aggregate-conditions 43/43 (more tests than before; no assertion relaxed, no skips).
- Aggregates now expand step.env and run both direct and approval-bridge full-CI paths plus a fail-closed negative case.
- aggregate-conditions now evaluates the real `if` of ci-integ / smoke-acceptance under cancelled() for full-CI, main PR, push, workflow_dispatch, gate failed/cancelled; only draft / unapproved dev fast-check may skip.
- Tried tightening workflow `if` for gate failure under non-ready_for_review actions; it broke 23 tools/ci delivery contract assertions, so reverted. Workflows unchanged.
- Other workflow-reading vitest files (80 files): all pass; 2 flaky under load (emulator-run, gates) pass alone 146/146. tools.ci.test_delivery_workflow_contract 22 OK, test_workflow_unit_partitioning 20 OK (with workflows unchanged).
