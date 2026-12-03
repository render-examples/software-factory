# Repository guide for agents

This file applies to the whole repository.

## Use the right guide

- Agent libraries, models, or harness adapters:
  [docs/configuration.md#agent-harnesses-and-models](docs/configuration.md#agent-harnesses-and-models)
  and [docs/runbooks/extend.md](docs/runbooks/extend.md#add-an-agent-harness)
- First deployment:
  [docs/runbooks/setup.md](docs/runbooks/setup.md)
- Repositories, labels, models, permissions, limits, or snapshots:
  [docs/configuration.md](docs/configuration.md)
- Agents, Workflows tasks, or GitHub triggers:
  [docs/runbooks/extend.md](docs/runbooks/extend.md)
- State, coordination, publishing, or security:
  [docs/architecture.md](docs/architecture.md)
- Local development:
  [CONTRIBUTING.md](CONTRIBUTING.md)

Follow runbooks in order. Stop at every human checkpoint. Do not claim setup
is complete until both `doctor` checks and the Triage smoke test pass.

## System boundaries

software-factory deploys two processes:

- `app/entrypoints/gateway.ts` verifies webhooks and starts tasks.
- `app/entrypoints/workflows.ts` registers and runs tasks.

Agents run inside Render Sandboxes. Only code in the Workflows service writes
to GitHub. Postgres holds factory state as an append-only event log
(`app/db/`), including which run owns each thread (a GitHub issue or pull
request, keyed `github:owner/name#issue-12`); only the two services connect to
it, and both apply its migrations at startup. GitHub holds
issues, specifications, pull requests, and reviews, and Render Workflows holds
task execution. The status comment is a view and is never read back.

Postgres, not GitHub labels, decides what a delivery means. Trigger labels are
commands, removed when their run starts. A comment resumes an issue only while
its latest root run finished waiting for a reply. Every issue and pull request
is its own thread; Autopilot starts PR Reviewer as a separate run on the draft
pull request it opens.

Two dependency rules are mandatory:

1. The Sandbox runner bundle (`app/runner/`, `app/harness/`, the agent
   definitions in `app/agents/`, `app/schemas/`, and `app/util/`)
   imports no host-only code: GitHub, Sandboxes, Workflows, runs, events, the
   database, config, `app/agent-runs/` (running an agent from the host), or
   `app/runner-bundle/` (building the bundle). `tests/agents-catalog.test.ts`
   enforces it.
2. `app/gateway/` does not import GitHub authentication, Sandboxes, agents, or
   workflows. The gateway holds no GitHub credential and runs no model. It
   builds thread keys with the dependency-free `app/threads/`.

Read the canonical
[security invariants](docs/architecture.md#security-invariants) before
changing credentials, run coordination, Sandboxes, publishing, or GitHub
writes.

## Code conventions

- Use strict TypeScript, ESM, and NodeNext. Relative imports end in `.js`.
  There are no path aliases.
- Biome uses tabs and a line width of 150.
- Import public module APIs through `index.ts` barrels. Do not export
  module-internal helpers.
- Validate every external or cross-process input with Zod at its boundary.
- Build agent output objects with `z.strictObject`. Bound strings and arrays.
- Keep task inputs and results small and JSON-serializable.
- Open Sandboxes through `withSandbox`. In GitHub tasks, call
  `run.trackSandbox()` immediately after opening one.
- Use `ExpectedFailure` only for expected messages safe to publish on GitHub.
  Keep outcome names in snake_case.
- Quote generated shell arguments with `shq`. Put long or
  security-sensitive Sandbox commands in `sandbox/` scripts.
- Pass model text through `app/format/` before writing it to GitHub.
- Inject GitHub, Sandbox, agent, and run-control dependencies into task
  implementations. Tests use fakes, never live services.
- Don't write code comments. Name things so the code explains itself, and
  put constraints in docs or tests. Tool directives (`biome-ignore`,
  `shellcheck`, shebangs) are the only exception.

## Tests

Test behavior at process and trust boundaries:

- authenticated input;
- user-visible output;
- authority and target selection;
- cleanup and cancellation; and
- security invariants.

Do not test private helper calls, incidental command sequences, task
registration, barrel exports, or formatting that users cannot observe. Assert
ordering only when it is part of a security contract.

Update tests when observable behavior or an invariant changes. A refactor
with unchanged behavior should not require new assertions.

`tests/agents-catalog.test.ts` protects unique agent IDs, tool authority, and
strict output schemas.

## Cross-cutting changes

- Configuration key: update `FactoryConfig` in `factory.config.ts` and
  `docs/configuration.md`. Check what the type system can't in
  `validateConfig` (`app/config/index.ts`).
- Environment variable: update `.env.example`, `SERVICE_ENV` and `ENV_GROUPS`
  in `scripts/lib/requirements.ts` (unless `render.yaml` wires it directly),
  and `docs/configuration.md`. Add non-harness secrets to `SECRET_ENV` so
  `doctor` and `preflight` redact them. Secrets belong in an env group, not a
  `sync: false` entry in `render.yaml`. Never link a group with GitHub App
  credentials or a model key to the gateway.
- App permission, event, or label: update
  `scripts/lib/requirements.ts`, setup behavior, and doctor tests.
- Agent harness: declare the env var of its key as the adapter's
  `credential`, its exact non-overlapping `credentialBroker` route, and the
  hosts it calls as its `egress`; setup and `doctor` derive the key list, and
  Sandbox allow-lists include every harness's hosts. It must give the model
  only the factory's tools; add it to `HARNESSES` in
  `tests/helpers/runner.ts` if it can run the conformance suite.
- Database migration: keep `app/db/migrations/` additive, because one service
  can run old code while the other migrates. Derive projections in
  `app/db/projections.ts` only from events so `npm run db:rebuild` can
  recreate them.
- Deploy and snapshot impact: check
  [What must be redeployed](docs/configuration.md#what-must-be-redeployed).

## Verify

```bash
npm run check
```

See [Contributing](CONTRIBUTING.md#verify-changes) for targeted and
change-specific checks.
