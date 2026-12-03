# Extension runbook

Use this runbook when adding an agent, an agent harness, a Render Workflows
task, or a GitHub trigger. It is written for coding agents working in a fork of
software-factory.

Read [Architecture](../architecture.md) first. Do not change the authority
boundary as part of an extension: agents propose typed values or file changes;
code in the Workflows service selects targets, validates results, and writes
to GitHub.

## Before editing

Inspect:

- `factory.config.ts`;
- `app/agents/`;
- `app/harness/`;
- `app/workflows/`;
- `app/schemas/`;
- `app/gateway/routes.ts`;
- `app/config/index.ts`;
- `scripts/lib/requirements.ts`; and
- the closest existing test.

Run `npm run check` before changing code. Record any existing failure and
preserve unrelated work.

Decide which change you need:

- **Agent only:** a new prompt, tool set, and typed result used by an existing
  task.
- **Agent harness:** another agent library or model client behind the runner
  contract.
- **GitHub task:** work attached to one issue or pull request that must stop
  when another run takes over.
- **Plain task:** maintenance work without an issue or pull request, such as
  snapshot refresh.
- **GitHub trigger:** a new authenticated event, label, or command that starts
  a task.

Do not add a task when an existing task can call the new agent and own the
result.

## Add an agent

### 1. Define the output

Add or reuse a schema in `app/schemas/`. Build every output object with
`z.strictObject`:

```typescript
export const Finding = z.strictObject({
  summary: z.string().min(1).max(4000),
  paths: z.array(z.string().min(1)).max(100),
});

export type Finding = z.infer<typeof Finding>;
```

Bound strings and arrays. The model sees this schema through the `submit`
tool, and the Workflows host validates the result again.

Export the schema from `app/schemas/index.ts`.

### 2. Add the prompt and definition

Create:

```text
app/agents/<agent-id>/
  index.ts
  prompt.md
```

Define the agent:

```typescript
import { piSonnet } from "../models.js";

export const finder = defineAgent({
  id: "finder",
  prompt: "finder/prompt.md",
  harness: piSonnet,
  tools: ["read", "ls", "bash"],
  output: Finding,
  maxTurns: 40,
});
```

The definition fixes the agent's authority:

- `id` must be unique and stable;
- `prompt` is relative to `app/agents/`;
- `harness` is a value from `app/agents/models.ts` or one built with an
  adapter from `app/harness/`;
- `tools` may include `read`, `ls`, `bash`, `edit`, and `write`;
- `output` is a bounded strict Zod object; and
- `maxTurns` is a positive model-call limit.

Grant `edit` or `write` only when the agent must change the checkout.
The read-only shell policy in `app/runner/tools/shell-policy.ts` guides
read-only agents; it is not a security boundary.

The prompt should explain the job, evidence requirements, limits, and when to
call `submit`. Put repository-, issue-, and run-specific data in the message
passed to `runAgent`, not in the prompt.

Export the agent from `app/agents/index.ts` and add it to `AGENTS` in
`app/agents/registry.ts`. The Sandbox runner is bundled from that list and
runs only the agents in it. Agent modules are bundled into the runner, so they
must not import host-only code.

### 3. Call the agent

Call the agent inside a Sandbox owned by the task:

```typescript
const result = await runAgent(finder, message, run.agentRunOptions(sandbox));
```

Use the typed `result.output`. Do not parse assistant text or accept a target
chosen by the model.

### 4. Test the authority

Add the agent to `tests/agents-catalog.test.ts`. Update the expected writer
list only if write tools are intentional.

Add task-level tests for the user-visible result and meaningful failures. Use
fakes; tests must not call GitHub, Render, or a model provider.

## Add an agent harness

A harness puts an agent library behind the runner. Inside the Sandbox, the
kernel ([`app/runner/core/kernel.ts`](../../app/runner/core/kernel.ts)) runs
the agent: it emits every protocol event, enforces `max_turns` and
`timeout_ms`, and owns the tools and the submission. A harness supplies a
driver that only translates the library.

1. Add an adapter in `app/harness/<name>.ts` that takes the library's own
   configuration and returns a `Harness` (`app/harness/types.ts`):
   - `name` and `label` name the library and model before a run;
   - `credential` is the env var on the Workflows service that holds its key;
   - `credentialBroker` is the exact HTTPS domain, methods, and paths where
     Render may inject that key, plus the header, basic-auth, cookie, or query
     injection. Keep routes narrow and non-overlapping;
   - `egress` lists the HTTPS hosts the library calls from the Sandbox, such
     as its model API. Sandboxes block every host not on their allow-list, so
     derive it from the library's configuration when you can; and
   - `driver` is a `Driver` (`app/runner/core/driver.ts`).
2. Write the driver in `app/runner/<name>/`. `open(ctx)` resolves the model
   and reports the library version; the session's `run()` converses with the
   model:
   - offer the model exactly `ctx.tools` and `ctx.submit`, bound to the
     library's tool type. Never offer the library's own shell, file, network,
     or subagent tools: their authority isn't the factory's;
   - turn off the library's discovery of instructions, skills, prompt
     templates, and plugins. `ctx.cwd` is the untrusted checkout, and a plugin
     would run its code with access to the brokered endpoint;
   - call `ctx.requestModel()` before every model request, retries included,
     and don't send the request when it returns false;
   - report text, usage, and tool calls and results through `ctx.report`; and
   - stop when `ctx.signal` aborts.
   `app/runner/pi/` is the reference.
3. Add the harness to `HARNESSES` in `tests/helpers/runner.ts` so it runs the
   conformance suite. Each entry builds the harness around a scripted model
   that plays the test's turns, using the library's own fake model (for
   example, Pi's fake provider). Production code has no test mode; if the
   library has no fake model, test it live.
4. The runner bundle is one self-contained file and the Sandbox has only
   Node, so the library must bundle with esbuild. If it holds the key in a
   process other than the runner, make that process non-dumpable before it
   reads the key, so tool subprocesses can't read its memory.
5. Export the adapter from `app/harness/index.ts` and use it in an agent
   definition or `app/agents/models.ts`.

`tests/agents-catalog.test.ts` fails if the bundle imports host-only code.

## Add a GitHub task

Use `defineGitHubTask()` for work attached to one issue or pull request. It
keeps run ownership, permission checks, status updates, and cancellation out
of the task body.

### 1. Define the task contract

1. Add a name to `TASKS` in `app/config/index.ts`.
2. Add a bounded input schema to `app/schemas/tasks.ts`.
3. Export the schema from `app/schemas/index.ts`.

Task input must carry trusted routing data from the authenticated webhook:
repository, installation, actor, issue or pull request number, and any commit SHA the task
must pin. Do not accept these values from agent output.

### 2. Declare the task

Create `app/workflows/<task-name>/index.ts`:

```typescript
export const exampleWorkflow = defineGitHubTask(
  {
    name: TASKS.example,
    title: "Example",
    input: ExampleInput,
    thread: (input) => ({ kind: "issue", number: input.issue }),
    trigger: (input) => ({ label: config.labels.example, number: input.issue }),
    timeoutSeconds: 3600,
  },
  async (run, input, deps): Promise<Outcome> => {
    // Code in the Workflows service owns all external writes.
    return { outcome: "completed", summary: "completed the example task." };
  },
);

export const runExample = exampleWorkflow.run;
```

`defineGitHubTask()` returns two explicit entry points:

- `exampleWorkflow.task` is the registered Render task definition. Pass it to
  `ctx.run()` from a parent workflow.
- `exampleWorkflow.run` calls the same body in-process with injectable
  dependencies for tests.

`trigger` names the label that started a root run, if one did, and the issue
or pull request it's on (`defineGitHubTask()` removes the command label once
the run starts; omit `trigger` for tasks started only by comments or parent
workflows).

GitHub tasks do not retry automatically. A retry can repeat model spend or
durable writes; a person starts a fresh run instead.

### 3. Use the run correctly

- Call `run.reportProgress()` before a major step.
- Open Sandboxes only through `withSandbox`.
- Call `run.trackSandbox(sandbox)` immediately after opening one.
- Pass `run.agentRunOptions(sandbox)` to `runAgent`.
- Call `run.assertCurrent()` immediately before a durable effect that
  `reportProgress()` does not already guard, and pass it to `publish()` as
  `assertOwned`.
- Throw `ExpectedFailure` only for an expected message safe to show on
  GitHub.
- Return a short snake_case `outcome`, user-facing `summary`, and relevant
  links.
- Call `run.awaitReply()` just before posting the comment that asks for a
  reply, return `waiting: "reply"`, and route the reply in `route()` with
  `replyTo` set to the waiting run (see [Workflow](../architecture.md#workflow)).

Only code in the Workflows service may call GitHub write methods. Format model
text through `app/format/` before publishing it.

### 4. Register the task

Import the task module from `app/workflows/index.ts`. Render registers tasks
when the module loads.

Keep task inputs and results small and JSON-serializable.

## Compose tasks

Use a GitHub-task parent to run registered child tasks in order:

```typescript
export const pipeline = defineGitHubTask(
  {
    name: TASKS.pipeline,
    title: "Pipeline",
    input: PipelineInput,
    thread: (input) => ({ kind: "issue", number: input.issue }),
    timeoutSeconds: 3600,
  },
  async (_run, input, _deps, ctx) => {
    if (!ctx.run) throw new Error("pipeline requires a Workflows context");
    const first = await ctx.run(firstWorkflow.task, input);
    if (first.state !== "done" || !first.data) {
      const state = first.state === "done" ? "done" : "failed";
      return { state, outcome: "stopped_at_first", summary: first.summary };
    }
    const second = await ctx.run(secondWorkflow.task, first.data);
    if (second.state !== "done") {
      return { state: "failed", outcome: "stopped_at_second", summary: second.summary };
    }
    return { outcome: "completed", summary: second.summary };
  },
);
```

Each `ctx.run()` starts a child task on separate compute and waits for its
typed result. The parent is the trace that owns the thread; each child starts
on the thread only while that trace is still its latest, becomes the current
stage in the status comment, records its own Sandbox, and runs its own
permission check.

Keep parent retries disabled. Retrying a parent can create new child runs and
repeat model spend. Return immediately after a child is cancelled, rejected,
or fails.

[`app/workflows/autopilot/index.ts`](../../app/workflows/autopilot/index.ts)
is the complete example.

## Add a plain Workflows task

Use the Render SDK's `task()` directly only when the work has no issue or pull
request. `app/workflows/refresh-snapshot.ts` is the reference.

A plain task must still:

- validate raw input at entry with Zod;
- resolve repositories through trusted configuration;
- set an explicit timeout and intentional retry policy;
- bound external work;
- return a small JSON-serializable result; and
- clean up every Sandbox it creates.

Do not use a plain task to bypass permission checks or status-comment
ownership for issue or pull request work.

## Add a GitHub trigger

`route()` maps an authenticated delivery to a validated task input without I/O.
GitHub labels and other payload state never carry thread state on their own.
When a delivery's meaning depends on thread state, `route()` returns a
`lookup`: the gateway reads `waiting` (the root run waiting for a reply, and its
task) from Postgres and passes it to `decide()`. The gateway records each
decision and replays it on redelivery.

1. Add the task name and input schema first.
2. Update `route()` in `app/gateway/routes.ts`.
3. Derive repository, installation, actor, issue or pull request, and commit
   from the authenticated payload. Work on a pull request runs on the pull
   request's own thread.
4. Use the GitHub delivery ID as the task idempotency key. For content-addressed
   maintenance work, use a deterministic key such as `repo@sha`.
5. Update `REQUIRED_EVENTS`, `REQUIRED_PERMISSIONS`, or `LABELS` in
   `scripts/lib/requirements.ts`.
6. Add route tests for the start case, ignored cases, and invalid input.
7. Rerun `npm run setup:github` after deployment.

Never put GitHub credentials or model calls in `app/gateway/`. The gateway
authenticates and routes; it does not perform the task.

Every GitHub write must create, update, or reuse an App-authored artifact
marker. Workflows idempotency alone expires and cannot protect a permanent
GitHub effect.

## Verify

Run:

```bash
npm run check
```

Use the additional checks in
[Contributing](../../CONTRIBUTING.md#verify-changes) when relevant.

Before handing off, confirm:

- all external and cross-process inputs are validated;
- the new agent has the minimum tools it needs;
- model output cannot select an external write target;
- the gateway still imports no GitHub auth, Sandbox, agent, or workflow code;
- the runner bundle (`app/runner/`, `app/harness/`, agent definitions,
  schemas, and `app/util/`) still imports no host-only code;
- GitHub tasks record their Sandbox before running an agent;
- tests cover the user-visible success and important failures; and
- documentation and setup requirements changed when the App contract changed.

## Deploy the extension

Check [What must be redeployed](../configuration.md#what-must-be-redeployed)
for which services and snapshots your change affects, plus:

- For a new environment variable, add it to `.env.example`, `SERVICE_ENV`, and
  `ENV_GROUPS` in `scripts/lib/requirements.ts` (and `SECRET_ENV` if it is a
  non-harness secret), add the value to `.env`, rerun `npm run setup:render`,
  and redeploy affected services (see
  [Environment groups](../configuration.md#environment-groups)).
- For a harness that introduces a new provider key, setup and `doctor` derive
  its `credential` automatically; add the key to `.env`, rerun
  `npm run setup:render`, define its narrow `credentialBroker` route, and
  deploy `factory-workflows`.

State the required deploy and refresh actions in the handoff.
