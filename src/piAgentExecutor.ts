import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ContextMetrics, createContextMetricsBuilder } from "./contextMetrics.js";
import { resolveSkill } from "./skillResolver.js";
import type {
  InputEnvelope,
  McpConfig,
  McpServerConfig,
  McpStringMap,
  OutputEnvelope,
  StepDefinition,
  StepExecutionHooks,
  WorkflowDefinition,
} from "./types.js";

export const DEFAULT_PI_COMMAND = "pi";

interface ResolvedPiSkill {
  name: string;
  origin: string;
  content: string;
}

interface PiAgentInputFile {
  input_envelope: InputEnvelope;
  step: StepDefinition;
  workflow?: Pick<WorkflowDefinition, "key" | "title" | "description" | "objectives" | "inputSchema" | "outputSchema">;
  resolved_skills: ResolvedPiSkill[];
  run: {
    attempt: number;
    runDir: string;
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolvePiAgentDir(): string {
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (!configured) return path.join(os.homedir(), ".pi", "agent");
  if (configured === "~") return os.homedir();
  if (configured.startsWith("~/")) return path.join(os.homedir(), configured.slice(2));
  return path.resolve(configured);
}

function mcpTransport(config: McpServerConfig): McpServerConfig["type"] | undefined {
  return config.type ?? (config.url ? "http" : config.command ? "stdio" : config.serverId ? "acp" : undefined);
}

function mcpLabel(config: McpConfig, index: number): string {
  if (typeof config === "string") {
    if (/^https?:\/\//i.test(config)) {
      try {
        return new URL(config).hostname;
      } catch {
        return `legacy-${index + 1}`;
      }
    }
    return `legacy-${index + 1}`;
  }
  return config.name || `entry-${index + 1}`;
}

function mcpObject(values: McpStringMap | undefined): Record<string, string> | undefined {
  if (!values) return undefined;
  return Array.isArray(values)
    ? Object.fromEntries(values.map(({ name, value }) => [name, value]))
    : values;
}

function sharedPiMcpFields(config: McpServerConfig): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (config.description !== undefined) fields.description = config.description;
  if (config.enabled !== undefined) fields.enabled = config.enabled;
  if (config.timeout !== undefined) fields.timeout = config.timeout;
  if (config.exposure !== undefined) fields.exposure = config.exposure;
  if (config.toolExposure !== undefined) fields.toolExposure = config.toolExposure;
  return fields;
}

function piMcpServer(
  config: McpConfig,
  index: number
): { name: string; config: Record<string, unknown> } | { skipped: string } | null {
  if (typeof config === "string") {
    if (!/^https?:\/\//i.test(config)) return { skipped: mcpLabel(config, index) };
    try {
      const hostname = new URL(config).hostname.replace(/[^a-zA-Z0-9_-]/g, "-");
      return {
        name: `mcp-${hostname || index + 1}`,
        config: { type: "http", url: config },
      };
    } catch {
      return { skipped: mcpLabel(config, index) };
    }
  }

  const label = mcpLabel(config, index);
  if (!config.name) return { skipped: label };
  if (config.enabled === false) return { name: config.name, config: { enabled: false } };

  const transport = mcpTransport(config);
  const shared = sharedPiMcpFields(config);
  if (transport === "http" || transport === "streamable-http") {
    if (!config.url) return { skipped: label };
    return {
      name: config.name,
      config: {
        ...shared,
        type: "http",
        url: config.url,
        ...(mcpObject(config.headers) ? { headers: mcpObject(config.headers) } : {}),
      },
    };
  }
  if (transport === "stdio") {
    if (!config.command) return { skipped: label };
    return {
      name: config.name,
      config: {
        ...shared,
        type: "stdio",
        command: config.command,
        args: config.args ?? [],
        ...(mcpObject(config.env) ? { env: mcpObject(config.env) } : {}),
        ...(config.cwd ? { cwd: config.cwd } : {}),
      },
    };
  }
  return { skipped: label };
}

function existingPath(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function linkPiAgentResources(sourceDir: string, targetDir: string): void {
  if (path.resolve(sourceDir) === path.resolve(targetDir)) return;
  const resources = [
    "auth.json",
    "mcp-auth.json",
    "models.json",
    "models-store.json",
    "settings.json",
    "AGENTS.md",
    "AGENTS.override.md",
    "AGENTS.MD",
    "CLAUDE.md",
    "CLAUDE.MD",
    "SYSTEM.md",
    "APPEND_SYSTEM.md",
    "keybindings.json",
    "trust.json",
    "extensions",
    "skills",
    "prompts",
    "themes",
  ];
  for (const resource of resources) {
    const sourcePath = path.join(sourceDir, resource);
    const targetPath = path.join(targetDir, resource);
    if (!existingPath(sourcePath) || existingPath(targetPath)) continue;
    fs.symlinkSync(sourcePath, targetPath);
  }
}

function readPiMcpServers(agentDir: string): Record<string, unknown> {
  const configPath = path.join(agentDir, "mcp.json");
  if (!fs.existsSync(configPath)) return {};
  const parsed: unknown = JSON.parse(fs.readFileSync(configPath, "utf-8"));
  const record = asRecord(parsed);
  if (record.mcpServers === undefined) return {};
  if (!isRecord(record.mcpServers)) throw new Error(`${configPath} must define mcpServers as an object`);
  return { ...record.mcpServers };
}

function preparePiMcpConfig(configs: McpConfig[], runDir: string): { agentDir?: string; skipped: string[] } {
  const servers: Array<{ name: string; config: Record<string, unknown> }> = [];
  const skipped: string[] = [];
  for (const [index, config] of configs.entries()) {
    const prepared = piMcpServer(config, index);
    if (!prepared) continue;
    if ("skipped" in prepared) {
      skipped.push(prepared.skipped);
    } else {
      servers.push(prepared);
    }
  }
  if (servers.length === 0) return { skipped };

  const agentDir = path.join(runDir, "pi-agent");
  fs.mkdirSync(agentDir, { recursive: true });
  const mergedServers = readPiMcpServers(resolvePiAgentDir());
  for (const server of servers) mergedServers[server.name] = server.config;
  fs.writeFileSync(path.join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: mergedServers }, null, 2), {
    encoding: "utf-8",
    mode: 0o600,
  });
  fs.chmodSync(path.join(agentDir, "mcp.json"), 0o600);
  linkPiAgentResources(resolvePiAgentDir(), agentDir);
  return { agentDir, skipped };
}

export function normalizeTimeout(value: unknown, fallbackMs = 600000): number {
  const timeout = Number(value ?? fallbackMs);
  if (!Number.isFinite(timeout) || timeout <= 0) return fallbackMs;
  return Math.floor(timeout);
}

function makeResult(
  step: StepDefinition,
  input: InputEnvelope,
  attempt: number,
  startedAt: number,
  status: OutputEnvelope["execution_status"],
  reason: string,
  extra: Record<string, unknown> = {},
  action: OutputEnvelope["qa_routing"]["action"] = "PROCEED"
): OutputEnvelope {
  return {
    step_id: step.key,
    execution_status: status,
    qa_routing: { action, feedback_reason: reason },
    mutated_payload: {
      stepKey: step.key,
      attempt,
      adapter: input.priming_configuration.adapter ?? "pi-agent",
      ...extra,
    },
    metadata: {
      execution_time_ms: Date.now() - startedAt,
      external_intervention_required: false,
    },
  };
}

function resolveCommand(payload: Record<string, unknown>): string {
  if (typeof payload.command === "string" && payload.command.trim()) return payload.command;
  if (process.env.WFM_PI_AGENT_COMMAND?.trim()) return process.env.WFM_PI_AGENT_COMMAND;
  return DEFAULT_PI_COMMAND;
}

function resolveArgs(payload: Record<string, unknown>): string[] {
  return Array.isArray(payload.args) ? payload.args.map((arg) => String(arg)) : [];
}

function safePathSegment(value: string): string {
  const safe = value.replace(/[^a-zA-Z0-9_.-]/g, "-");
  return safe || "run";
}

function resolveRunDir(
  payload: Record<string, unknown>,
  step: StepDefinition,
  input: InputEnvelope,
  attempt: number
): string {
  if (typeof payload.runDir === "string" && payload.runDir.trim()) {
    fs.mkdirSync(payload.runDir, { recursive: true });
    return payload.runDir;
  }

  const runDir = path.join(
    process.cwd(),
    ".wfm",
    "agents",
    safePathSegment(input.global_context.workflow_id),
    safePathSegment(step.key),
    `attempt-${attempt}`
  );
  fs.mkdirSync(runDir, { recursive: true });
  return runDir;
}

function buildInputFile(
  step: StepDefinition,
  input: InputEnvelope,
  attempt: number,
  runDir: string,
  workflow?: WorkflowDefinition,
  workflowFilePath?: string
): PiAgentInputFile {
  const resolvedSkills: ResolvedPiSkill[] = [];
  if (workflow && workflowFilePath) {
    for (const name of input.priming_configuration.required_skills) {
      const resolved = resolveSkill(name, workflow, workflowFilePath);
      if (resolved) {
        resolvedSkills.push({ name, origin: resolved.origin, content: resolved.content });
      }
    }
  }

  return {
    input_envelope: input,
    step,
    workflow: workflow
      ? {
          key: workflow.key,
          title: workflow.title,
          description: workflow.description,
          objectives: workflow.objectives,
          inputSchema: workflow.inputSchema,
          outputSchema: workflow.outputSchema,
        }
      : undefined,
    resolved_skills: resolvedSkills,
    run: { attempt, runDir },
  };
}

function sanitizeSkillName(name: string): string {
  const safe = name.replace(/[^a-zA-Z0-9_.-]/g, "-");
  return safe || "skill";
}

function writeSkillFiles(runDir: string, skills: ResolvedPiSkill[]): string[] {
  const skillPaths: string[] = [];
  skills.forEach((skill, index) => {
    const skillDir = path.join(runDir, "skills", `${index}-${sanitizeSkillName(skill.name)}`);
    fs.mkdirSync(skillDir, { recursive: true });
    const skillPath = path.join(skillDir, "SKILL.md");
    fs.writeFileSync(skillPath, skill.content, "utf-8");
    skillPaths.push(skillPath);
  });
  return skillPaths;
}

function computeContextMetrics(input: InputEnvelope, resolvedSkills: ResolvedPiSkill[]): ContextMetrics {
  const metrics = createContextMetricsBuilder();
  for (const systemPrompt of input.priming_configuration.system_prompts) {
    metrics.addSystemPrompts(systemPrompt);
  }
  for (const skill of resolvedSkills) {
    metrics.addSkill(skill.name, skill.content);
  }
  if (Object.keys(input.global_context.global_state).length > 0) {
    metrics.addGlobalState(JSON.stringify(input.global_context.global_state));
  }
  if (Object.keys(input.step_context.previous_output).length > 0) {
    metrics.addPreviousOutput(JSON.stringify(input.step_context.previous_output));
  }
  const context = input.priming_configuration.context;
  if (typeof context === "string" && context.trim()) {
    metrics.addContext(context);
  } else if (context && typeof context === "object" && Object.keys(context).length > 0) {
    metrics.addContext(JSON.stringify(context));
  }
  metrics.addObjective(input.step_context.step_objective);
  return metrics.build();
}

function describeMcp(config: McpConfig): string {
  if (typeof config === "string") return config;
  return config.type ? `${config.name} (${config.type})` : config.name;
}

function describeContext(context: InputEnvelope["priming_configuration"]["context"]): string | null {
  if (typeof context === "string") {
    return context.trim() ? context : null;
  }
  if (context && Object.keys(context).length > 0) {
    return JSON.stringify(context, null, 2);
  }
  return null;
}

function buildPrompt(step: StepDefinition, input: InputEnvelope, inputPath: string, outputPath: string): string {
  const lines: string[] = ["You are executing a single step of an orchestrated workflow run."];

  if (input.global_context.primary_objective.trim()) {
    lines.push("", `Workflow objective: ${input.global_context.primary_objective}`);
  }
  if (input.global_context.workflow_objectives.length > 0) {
    lines.push(`Workflow goals: ${input.global_context.workflow_objectives.join("; ")}`);
  }

  lines.push("", `Step key: ${step.key}`);
  const objective = step.objective ?? input.step_context.step_objective;
  if (objective.trim()) {
    lines.push(`Step objective: ${objective}`);
  }

  if (Object.keys(input.step_context.previous_output).length > 0) {
    lines.push("", "Previous step output:", JSON.stringify(input.step_context.previous_output, null, 2));
  }

  const context = describeContext(input.priming_configuration.context);
  if (context) {
    lines.push("", "Additional context:", context);
  }

  if (input.priming_configuration.mcp_endpoints.length > 0) {
    lines.push(
      "",
      `MCP servers declared for this step: ${input.priming_configuration.mcp_endpoints.map(describeMcp).join(", ")}`
    );
  }

  lines.push(
    "",
    `The full structured step input is available at ${inputPath}.`,
    "",
    "Complete the step objective now.",
    `When you are done, write a JSON result envelope to ${outputPath} with this shape:`,
    `{"step_id":"${step.key}","execution_status":"SUCCESS"|"FAILED"|"QA_REJECTED","qa_routing":{"action":"PROCEED"|"RETRY_CURRENT"|"ROLLBACK_PREVIOUS"|"RESTART_ALL","feedback_reason":"<short reason>"},"mutated_payload":{<step results>},"metadata":{"execution_time_ms":0,"external_intervention_required":false}}`,
    "If you cannot write that file, simply finish with a clear final response; a successful exit is recorded as step success and your response text becomes the step output."
  );

  return lines.join("\n");
}

function buildPiArgs(
  payload: Record<string, unknown>,
  input: InputEnvelope,
  skillPaths: string[],
  prompt: string,
  sessionDir: string
): string[] {
  const args = resolveArgs(payload);
  args.push("--print", "--mode", "json", "--session-dir", sessionDir);
  if (input.priming_configuration.model) {
    args.push("--model", input.priming_configuration.model);
  }
  for (const systemPrompt of input.priming_configuration.system_prompts) {
    args.push("--append-system-prompt", systemPrompt);
  }
  for (const skillPath of skillPaths) {
    args.push("--skill", skillPath);
  }
  args.push(prompt);
  return args;
}

interface PiStreamActivity {
  activity?: string;
  assistantText?: string;
  sessionId?: string;
}

function piStreamActivity(line: string): PiStreamActivity | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const event = asRecord(parsed);
  const type = typeof event.type === "string" ? event.type : undefined;
  if (!type) return null;

  if (type === "session") {
    const sessionId = typeof event.id === "string" ? event.id : undefined;
    return sessionId ? { sessionId, activity: `[pi session] ${sessionId}\n` } : null;
  }

  if (type === "message_update") {
    const update = asRecord(event.assistantMessageEvent);
    if (update.type === "text_delta" && typeof update.delta === "string") {
      return { assistantText: update.delta, activity: update.delta };
    }
    return null;
  }

  if (type === "tool_execution_start") {
    const toolName = typeof event.toolName === "string" ? event.toolName : "tool";
    return { activity: `\n[pi tool] ${toolName} started\n` };
  }

  if (type === "tool_execution_end") {
    const toolName = typeof event.toolName === "string" ? event.toolName : "tool";
    return { activity: `[pi tool] ${toolName} ${event.isError === true ? "failed" : "completed"}\n` };
  }

  if (type === "agent_start" || type === "turn_start") {
    return { activity: `[pi] ${type.replace("_", " ")}\n` };
  }

  if (type === "agent_end" || type === "turn_end") {
    return { activity: `[pi] ${type.replace("_", " ")}\n` };
  }

  return null;
}

function normalizeOutputEnvelope(
  raw: unknown,
  step: StepDefinition,
  input: InputEnvelope,
  attempt: number,
  startedAt: number,
  contextMetrics: ContextMetrics
): OutputEnvelope {
  const record = asRecord(raw);
  const metadata = asRecord(record.metadata);
  const qaRouting = asRecord(record.qa_routing);
  const status = String(record.execution_status ?? "SUCCESS") as OutputEnvelope["execution_status"];
  const action = String(qaRouting.action ?? "PROCEED") as OutputEnvelope["qa_routing"]["action"];

  return {
    step_id: typeof record.step_id === "string" && record.step_id.trim() ? record.step_id : step.key,
    execution_status: status,
    qa_routing: {
      action,
      feedback_reason: typeof qaRouting.feedback_reason === "string" ? qaRouting.feedback_reason : "",
    },
    mutated_payload: {
      stepKey: step.key,
      attempt,
      adapter: input.priming_configuration.adapter ?? "pi-agent",
      contextMetrics,
      ...asRecord(record.mutated_payload),
    },
    metadata: {
      execution_time_ms:
        typeof metadata.execution_time_ms === "number" ? metadata.execution_time_ms : Date.now() - startedAt,
      external_intervention_required: metadata.external_intervention_required === true,
      intervention_details: asRecord(metadata.intervention_details),
    },
  };
}

export function executePiAgentStep(
  step: StepDefinition,
  input: InputEnvelope,
  attempt: number,
  workflow?: WorkflowDefinition,
  workflowFilePath?: string,
  hooks?: StepExecutionHooks
): Promise<OutputEnvelope> {
  const startedAt = Date.now();
  let payload: Record<string, unknown>;
  let timeoutMs: number;
  let runDir: string;
  let inputPath: string;
  let outputPath: string;
  let command: string;
  let args: string[];
  let contextMetrics: ContextMetrics;
  let sessionDir: string;
  let piAgentDir: string | undefined;

  try {
    payload = asRecord(step.taskSpec?.payload);
    timeoutMs = normalizeTimeout(payload.timeoutMs);
    runDir = resolveRunDir(payload, step, input, attempt);
    sessionDir = path.join(runDir, "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    inputPath = path.join(runDir, "input.json");
    outputPath = path.join(runDir, "output.json");
    // A fixed runDir is reused across attempts; a leftover output.json would be
    // read as this attempt's result if the agent exits 0 without writing one.
    fs.rmSync(outputPath, { force: true });
    command = resolveCommand(payload);

    const inputFile = buildInputFile(step, input, attempt, runDir, workflow, workflowFilePath);
    fs.writeFileSync(inputPath, JSON.stringify(inputFile, null, 2), "utf-8");

    const piMcpConfig = preparePiMcpConfig(input.priming_configuration.mcp_endpoints, runDir);
    piAgentDir = piMcpConfig.agentDir;
    if (piMcpConfig.skipped.length > 0) {
      hooks?.onStderr?.(`[pi] ignoring unsupported MCP entries: ${piMcpConfig.skipped.join(", ")}\n`);
    }

    const skillPaths = writeSkillFiles(runDir, inputFile.resolved_skills);
    const prompt = buildPrompt(step, input, inputPath, outputPath);
    fs.writeFileSync(path.join(runDir, "prompt.txt"), prompt, "utf-8");
    args = buildPiArgs(payload, input, skillPaths, prompt, sessionDir);
    contextMetrics = computeContextMetrics(input, inputFile.resolved_skills);
  } catch (err) {
    const result = makeResult(step, input, attempt, startedAt, "FAILED", `Pi setup failed: ${(err as Error).message}`);
    hooks?.onFinished?.({ executionStatus: result.execution_status });
    return Promise.resolve(result);
  }

  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          ...(piAgentDir ? { PI_CODING_AGENT_DIR: piAgentDir } : {}),
          WFM_PI_INPUT_FILE: inputPath,
          WFM_PI_OUTPUT_FILE: outputPath,
        },
      });
    } catch (err) {
      resolve(
        makeResult(step, input, attempt, startedAt, "FAILED", (err as Error).message, {
          command,
          inputPath,
          outputPath,
          timeoutMs,
          contextMetrics,
          runDir,
          sessionDir,
        })
      );
      return;
    }

    hooks?.onStarted?.({
      command,
      inputPath,
      outputPath,
      timeoutMs,
      contextMetrics,
      sessionDir,
      piAgentDir,
      outputMode: "json",
    });

    const outChunks: string[] = [];
    const assistantChunks: string[] = [];
    const errChunks: string[] = [];
    let stdoutLineBuffer = "";
    let piSessionId: string | undefined;

    const emitStdoutLine = (line: string): void => {
      const activity = piStreamActivity(line);
      if (!activity) {
        hooks?.onStdout?.(`${line}\n`);
        return;
      }
      if (activity.sessionId) {
        piSessionId = activity.sessionId;
      }
      if (activity.assistantText) {
        assistantChunks.push(activity.assistantText);
      }
      if (activity.activity) {
        hooks?.onStdout?.(activity.activity);
      }
    };

    const flushStdoutLines = (final = false): void => {
      let newlineIndex = stdoutLineBuffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = stdoutLineBuffer.slice(0, newlineIndex).replace(/\r$/, "");
        stdoutLineBuffer = stdoutLineBuffer.slice(newlineIndex + 1);
        if (line) emitStdoutLine(line);
        newlineIndex = stdoutLineBuffer.indexOf("\n");
      }
      if (final && stdoutLineBuffer) {
        emitStdoutLine(stdoutLineBuffer.replace(/\r$/, ""));
        stdoutLineBuffer = "";
      }
    };

    child.stdout?.setEncoding("utf-8");
    child.stderr?.setEncoding("utf-8");
    child.stdout?.on("data", (chunk: string) => {
      outChunks.push(chunk);
      stdoutLineBuffer += chunk;
      flushStdoutLines();
    });
    child.stderr?.on("data", (chunk: string) => {
      errChunks.push(chunk);
      hooks?.onStderr?.(chunk);
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      const terminationSignal = "SIGTERM";
      child.kill(terminationSignal);
      flushStdoutLines(true);
      const result = makeResult(
        step,
        input,
        attempt,
        startedAt,
        "FAILED",
        `timed out after ${timeoutMs}ms`,
        {
          command,
          args,
          inputPath,
          outputPath,
          timeoutMs,
          timedOut: true,
          terminationSignal,
          stdout: outChunks.join(""),
          stderr: errChunks.join(""),
          contextMetrics,
          runDir,
          sessionDir,
          piSessionId,
        }
      );
      hooks?.onFinished?.({ executionStatus: result.execution_status, timedOut: true, terminationSignal });
      resolve(result);
    }, timeoutMs);

    child.on("error", (err) => {
      clearTimeout(timer);
      if (timedOut) return;
      flushStdoutLines(true);
      const result = makeResult(step, input, attempt, startedAt, "FAILED", err.message, {
        command,
        inputPath,
        outputPath,
        timeoutMs,
        stdout: outChunks.join(""),
        stderr: errChunks.join(""),
        contextMetrics,
        runDir,
        sessionDir,
        piSessionId,
      });
      hooks?.onFinished?.({ executionStatus: result.execution_status });
      resolve(result);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return;
      flushStdoutLines(true);
      const stdout = outChunks.join("");
      const stderr = errChunks.join("");
      const exitStatus = code ?? 1;

      if (exitStatus !== 0) {
        const result = makeResult(step, input, attempt, startedAt, "FAILED", `${command} exited with status ${exitStatus}`, {
          command,
          inputPath,
          outputPath,
          exitStatus,
          stdout,
          stderr,
          contextMetrics,
          runDir,
          sessionDir,
          piSessionId,
        });
        hooks?.onFinished?.({ executionStatus: result.execution_status, exitStatus });
        resolve(result);
        return;
      }

      if (!fs.existsSync(outputPath)) {
        const result = makeResult(
          step,
          input,
          attempt,
          startedAt,
          "SUCCESS",
          "pi completed without a result envelope; using response text",
          {
            command,
            inputPath,
            outputPath,
            exitStatus,
            response: assistantChunks.join("").trim() || stdout.trim(),
            contextMetrics,
            runDir,
            sessionDir,
            piSessionId,
          }
        );
        hooks?.onFinished?.({ executionStatus: result.execution_status, exitStatus });
        resolve(result);
        return;
      }

      try {
        const rawOutput = JSON.parse(fs.readFileSync(outputPath, "utf-8")) as unknown;
        const result = normalizeOutputEnvelope(rawOutput, step, input, attempt, startedAt, contextMetrics);
        result.mutated_payload.runDir = runDir;
        result.mutated_payload.sessionDir = sessionDir;
        if (piSessionId) {
          result.mutated_payload.piSessionId = piSessionId;
        }
        hooks?.onFinished?.({ executionStatus: result.execution_status, exitStatus });
        resolve(result);
      } catch (err) {
        const result = makeResult(step, input, attempt, startedAt, "FAILED", `Invalid Pi result envelope: ${(err as Error).message}`, {
          command,
          inputPath,
          outputPath,
          exitStatus,
          stdout,
          stderr,
          contextMetrics,
          runDir,
          sessionDir,
          piSessionId,
        });
        hooks?.onFinished?.({ executionStatus: result.execution_status, exitStatus });
        resolve(result);
      }
    });
  });
}
