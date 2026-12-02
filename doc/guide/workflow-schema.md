# Workflow Schema

Workflow definitions can be provided as:

- Markdown files with YAML frontmatter (`.md`)
- JSON files (`.json`)

The parser expects `key`, `title`, and `steps` at minimum.

## Minimal examples

Markdown:

```md
---
key: minimal-demo
title: Minimal Demo
steps:
  - key: plan
    kind: task
    taskSpec:
      init:
        skills: [planning]
        mcps: [filesystem]
        systemPrompts: [Keep the plan concise]
---
```

JSON:

```json
{
  "key": "minimal-demo",
  "title": "Minimal Demo",
  "steps": [
    {
      "key": "plan",
      "kind": "task",
      "taskSpec": {
        "init": {
          "skills": ["planning"],
          "mcps": ["filesystem"],
          "systemPrompts": ["Keep the plan concise"]
        }
      }
    }
  ]
}
```

Structured MCP entries use a server `name` plus one transport: `http`/`streamable-http` with `url` and optional `headers`, `stdio` with `command`, optional `args`, `env`, and `cwd`, `sse` with `url`, or `acp` with `serverId`. Legacy string entries remain accepted; HTTP(S) strings are forwarded to ACP, and other strings are retained in the Pi prompt for compatibility.

```yaml
mcps:
  - name: agent-sandbox
    type: http
    url: https://example.test/mcp
    headers:
      Authorization: "Bearer ${AGENT_SANDBOX_TOKEN}"
  - name: local-tools
    type: stdio
    command: npx
    args: [-y, my-tools]
    env:
      API_KEY: "${TOOLS_API_KEY}"
```

The Pi adapter writes named `http`/`streamable-http` and `stdio` entries to a per-run `PI_CODING_AGENT_DIR` and merges them with the user's existing Pi MCP servers. ACP receives every supported transport through `session/new`; disabled entries are not connected.

## Top-level fields

- `key` (required): unique workflow identifier
- `title` (required): default run objective
- `description`: optional summary
- `objectives`: optional list of run-level objectives
- `inputSchema`: optional JSON schema-like shape for inputs
- `outputSchema`: optional JSON schema-like shape for outputs
- `defaultRetryPolicy.maxAttempts`: fallback retry attempts for steps
- `steps` (required): ordered list of step definitions

## Step fields

- `key` (required): step id
- `kind` (required): `task | approval | system`
- `objective`: optional step-level objective
- `dependsOn`: list of prerequisite step keys
- `retryPolicy.maxAttempts`: step-level retry override
- `validation.mode`: `none | human | external | agent` — see [Validation](#validation) below for the `agent` mode fields and routing semantics
- `validation.required`, `validation.autoConfirm`
- `taskSpec.adapterKey`: optional; omitted task adapters run with `pi-agent`. Explicit values are `pi-agent | mock | acp | opencode | codex | claude-code | kimi | gemini | qwen`.
- `taskSpec.init.context`
- `taskSpec.init.skills`
- `taskSpec.init.mcps` (legacy strings or structured MCP server configs; supported transports are mapped to Pi and ACP adapter formats)
- `taskSpec.init.systemPrompts`
- `taskSpec.init.model`
- `taskSpec.payload.mockResult`: `success | retry | rollback | restart | yield | fail`
- `taskSpec.payload.requiredEnv`: optional list of environment variables required before a real adapter can run
- Subprocess payload fields (for `pi-agent`, and the deprecated bespoke `claude-code` / `opencode` executors):
  - `taskSpec.payload.command`: executable to spawn; defaults to `pi` for `pi-agent` (override with `WFM_PI_AGENT_COMMAND` or this field)
  - `taskSpec.payload.args`: extra argv entries prepended before the adapter's own flags (e.g. `--print`, model/skill flags, the prompt)
  - `taskSpec.payload.runDir`: directory holding `input.json`/`output.json`/`prompt.txt` for the step; defaults to a fresh temp directory per attempt
  - `taskSpec.payload.timeoutMs`: milliseconds WFM waits before sending `SIGTERM` to the child and failing the step. Must be a positive finite number or it falls back to the adapter default. Defaults: `600000` (10 minutes) for `pi-agent`, `120000` for the legacy `claude-code` executor. A step that legitimately runs long (e.g. a real API-backed collector script) should set this explicitly rather than relying on the default.
  - When the timer fires, the step's `mutated_payload` carries `timedOut: true` and `terminationSignal: "SIGTERM"` in addition to the captured `stdout`/`stderr`, so a WFM-side timeout is distinguishable from the child exiting on its own (`"<command> exited with status N"`, no `timedOut` field) or from a child that fails and reports its own error out-of-band.
- ACP payload fields (for `acp` and the ACP-routed `claude-code | opencode | codex | kimi | gemini | qwen`):
  - `taskSpec.payload.useRealAdapter`: for `acp`, `claude-code`, `codex`, `kimi`, `gemini`, and `qwen`, set `true` to run the agent through ACP (otherwise the step mocks). `opencode` is the exception — it runs real by default through ACP; set `false` to opt out to the mock executor.
  - `taskSpec.payload.acpCommand` / `acpArgs`: explicit ACP agent command and args
  - `taskSpec.payload.acpAgent`: a preset name (`claude-code | opencode | gemini | codex | kimi | qwen`) when `adapterKey` is `acp`
  - `taskSpec.payload.acpPermissions`: `allow` (default) | `deny` | `reads-only`
  - `taskSpec.payload.acpAuthMethod`: ACP auth method id when the agent requires authentication
  - `taskSpec.payload.legacyExecutor`: `claude-code` only — set `true` to use the deprecated bespoke `claude` subprocess executor instead of ACP
- `approvalSpec.autoApprove`, `approvalSpec.validation`

## Validation

`validation.mode` gates how a step's execution result is confirmed before the run proceeds:

- `none`: no confirmation required
- `human`: requires `--confirm stepKey`, `--auto-confirm-all`, or step-level `autoConfirm`
- `external`: resolved by an outside system (a webhook, another process) calling the attach API's approve/resume endpoints
- `agent`: a second, independent agent call validates the step's output against explicit criteria (see below)

Common fields: `validation.required` (whether confirmation is mandatory at all) and `validation.autoConfirm` (skip confirmation and treat the step as pre-approved).

### `mode: "agent"` and `AgentValidationSpec`

Set `validation.agent` to configure the validator call:

- `agent.adapterKey`: optional; one of the supported adapters (`pi-agent | mock | acp | opencode | codex | claude-code | kimi | gemini | qwen`). Defaults to the validated step's own `taskSpec.adapterKey` when omitted.
- `agent.criteria`: optional natural-language acceptance criteria the validator checks the step's output against. Prefer criteria phrased as a checkable fact ("tests pass," "no unrelated files changed") over subjective taste calls.
- `agent.init`: optional `TaskInitConfig` (`model`, `skills`, `mcps`, `systemPrompts`, `context`) for the validator's own agent call — independent of the validated step's `taskSpec.init`.
- `agent.payload`: optional adapter payload, e.g. `{ mockResult: "success" }` to drive the mock adapter through agent validation during a dry run.

```yaml
validation:
  mode: agent
  required: true
  autoConfirm: false
  agent:
    criteria: "tests pass, the fix addresses a root cause, and no unrelated files changed"
    init:
      model: openrouter/anthropic/claude-sonnet-4
```

**Routing semantics:** the validator's verdict is folded into the same QA routing the engine uses for a step's own self-reported result — an execution status (`SUCCESS`, `FAILED`, `QA_REJECTED`, `YIELD_EXTERNAL`) plus an action: `PROCEED` continues to the next step, `RETRY_CURRENT` reruns the validated step, `ROLLBACK_PREVIOUS` reruns an earlier step, `RESTART_ALL` restarts the run. Retries from an agent-validation rejection are bounded by the step's `retryPolicy.maxAttempts` (or `defaultRetryPolicy.maxAttempts`) like any other rejection. The engine emits `step.validation_started` and `step.validation_finished` events around the validator call.

`mode: agent` runs unconditionally once a step's own execution finishes — `--auto-confirm-all` and step-level `autoConfirm` never skip it, because it is a QA gate on the output, not a human sign-off gate.

**Restriction:** `mode: agent` is not allowed on an approval step's `approvalSpec.validation` — the parser rejects it (`Approval step <key> cannot use agent validation`). Use a dedicated `kind: task` step with `validation.mode: agent` upstream of the approval instead.

**Approval-step gotcha:** an unset step-level `validation` defaults to `{ mode: "none", required: false, autoConfirm: true }` — including on `approval` steps. Because `canConfirm` checks the step's own `validation.autoConfirm` before `approvalSpec.validation.autoConfirm`, an approval step that only sets `approvalSpec.validation` (and leaves top-level `validation` unset) will silently auto-approve instead of waiting for a human. Always set both `validation` and `approvalSpec.validation` on an approval step, with matching `mode`/`required`/`autoConfirm`. See [Authoring Workflows With an Agent](/guide/authoring-with-an-agent#approvals-human-decides-or-the-agent-decides-for-you) for a worked example.

## Validation rules enforced by the CLI

- step keys must be unique
- every dependency must reference an existing step
- dependencies must not form a cycle
- `kind` must be one of `task`, `approval`, `system`
- adapter key must be one of the supported adapters
- MCP object names, transports, required transport fields, header/env maps, and exposure values must be valid
- validation mode must be `none`, `human`, `external`, or `agent`
- `mode: agent` is not allowed on an approval step's `approvalSpec.validation`
- when `validation.mode` is `agent` and `validation.agent.adapterKey` is set, it must be one of the supported adapters

## Runtime preflight

`wfm run` also checks host runtime requirements before execution starts:

- omitted task adapters use `pi-agent` and require the configured `pi` command (override with `WFM_PI_AGENT_COMMAND` or `taskSpec.payload.command`)
- ACP-routed steps require the resolved ACP agent command on `PATH` (`acpCommand` / `acpAgent` preset / `WFM_ACP_COMMAND`); `opencode` steps require it by default since they run real unless opted out with `payload.useRealAdapter: false`
- legacy `claude-code` steps (with `payload.legacyExecutor: true`) require the `claude` CLI
- known provider models require `OPENROUTER_API_KEY`, `OPENAI_API_KEY`, or `ANTHROPIC_API_KEY` (not enforced for `pi-agent` or ACP steps, since those agents manage their own auth)
- custom LLM clients can declare required keys in `taskSpec.payload.requiredEnv`

Use `wfm doctor` to inspect host setup. Use `wfm doctor <workflow>` to run schema validation and runtime preflight without executing any steps.

Current adapter implementation status:

- `pi-agent`: real host adapter driving the `pi` coding agent CLI; default for omitted `taskSpec.adapterKey`
- `mock`: deterministic in-process simulator
- `acp`: Agent Client Protocol adapter; connects to any ACP agent over JSON-RPC/stdio when `useRealAdapter` is true and an agent command resolves. Set `payload.acpAgent: gemini` (or `acpCommand`/`acpArgs`) to use the Gemini CLI.
- `opencode`: runs real by default through ACP (`opencode acp`); requires the `opencode` CLI on the host unless `payload.useRealAdapter: false` opts the step out to a mock
- `codex`: routed through ACP via the `codex-acp` bridge when `useRealAdapter` is true (`codex` itself has no native ACP). Install the bridge with `npm install -g @agentclientprotocol/codex-acp`; it reuses the codex CLI's own auth (`codex login` or API key).
- `claude-code`: routed through ACP via the `claude-code-acp` bridge when `useRealAdapter` is true; bespoke executor deprecated (`payload.legacyExecutor`)
- `kimi`: routed through ACP via the `kimi` CLI's native ACP mode (`kimi acp`) when `useRealAdapter` is true. No bridge package needed — Kimi speaks ACP directly, the same way `opencode`/`gemini` do. It reuses the Kimi CLI's own auth (`/login` inside the CLI).
- `gemini`: routed through ACP via the official Gemini CLI's native ACP mode (`gemini --experimental-acp`) when `useRealAdapter` is true. No bridge package needed. Install with the Gemini CLI (npm package `@google/gemini-cli`); it reuses the Gemini CLI's own auth.
- `qwen`: routed through ACP via the official Qwen Code CLI's native ACP mode (`qwen --acp --experimental-skills`) when `useRealAdapter` is true. No bridge package needed. Install with Qwen Code (npm package `@qwen-code/qwen-code`); it reuses the Qwen Code CLI's own auth.

When a step explicitly selects a non-pi adapter but the real path is not enabled (no `useRealAdapter`, or no resolvable ACP agent command), the step runs as a mock. `wfm doctor <workflow>` reports this under "Adapter warnings" and `wfm run` prints a warning before execution, so the fallback is never silent. `opencode` is the one adapter this doesn't apply to by default — it runs real without any opt-in flag, so an unresolvable agent command is reported as a warning rather than a silent fallback; an explicit `payload.useRealAdapter: false` opts out to the mock intentionally, with no warning.
