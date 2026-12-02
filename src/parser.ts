import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import { SUPPORTED_ADAPTERS, resolveTaskAdapter } from "./adapters.js";
import type { AdapterKey, McpExposure, McpStringMap, McpTransport, SkillEntry, WorkflowDefinition } from "./types.js";

const SKILL_NAME_PATTERN = /^[a-zA-Z0-9_.-]+$/;
const MCP_NAME_PATTERN = /^[a-zA-Z0-9_-]+$/;
const MCP_TRANSPORTS: McpTransport[] = ["http", "streamable-http", "sse", "stdio", "acp"];
const MCP_EXPOSURES: McpExposure[] = ["codemode", "codemode-deferred", "deferred", "direct", "hidden"];

function hashContentSha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function isSafeSkillName(name: string): boolean {
  return !!name && SKILL_NAME_PATTERN.test(name);
}

function isAllowedLocalSkillSourcePath(source: string): boolean {
  if (!source || path.isAbsolute(source) || source.includes("\\") || source.includes("..")) return false;
  const normalized = path.posix.normalize(source);
  const withoutDot = normalized.startsWith("./") ? normalized.slice(2) : normalized;
  if (!withoutDot.startsWith("skills/")) return false;
  return withoutDot.endsWith("/SKILL.md");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");
}

function isStringMap(value: unknown): value is McpStringMap {
  if (Array.isArray(value)) {
    return value.every(
      (entry) => isRecord(entry) && typeof entry.name === "string" && typeof entry.value === "string"
    );
  }
  return isStringRecord(value);
}

function validateMcpEntry(entry: unknown, stepKey: string, index: number, errors: string[]): void {
  if (typeof entry === "string") {
    if (!entry.trim()) errors.push(`Step ${stepKey} MCP entry ${index + 1} must not be empty`);
    return;
  }
  if (!isRecord(entry)) {
    errors.push(`Step ${stepKey} MCP entry ${index + 1} must be a string or object`);
    return;
  }

  const name = entry.name;
  if (typeof name !== "string" || !name.trim()) {
    errors.push(`Step ${stepKey} MCP entry ${index + 1} must define a name`);
  } else if (!MCP_NAME_PATTERN.test(name)) {
    errors.push(`Step ${stepKey} MCP name must contain only letters, numbers, "_", or "-": ${name}`);
  }

  const rawType = entry.type;
  if (rawType !== undefined && (typeof rawType !== "string" || !MCP_TRANSPORTS.includes(rawType as McpTransport))) {
    errors.push(`Step ${stepKey} MCP entry ${index + 1} has an unsupported transport: ${String(rawType)}`);
  }
  const transport =
    typeof rawType === "string" && MCP_TRANSPORTS.includes(rawType as McpTransport)
      ? (rawType as McpTransport)
      : typeof entry.url === "string"
        ? "http"
        : typeof entry.command === "string"
          ? "stdio"
          : typeof entry.serverId === "string"
            ? "acp"
            : undefined;

  if (
    (transport === "http" || transport === "streamable-http" || transport === "sse") &&
    (typeof entry.url !== "string" || !entry.url.trim())
  ) {
    errors.push(`Step ${stepKey} MCP entry ${index + 1} requires url for ${transport}`);
  }
  if (transport === "stdio" && (typeof entry.command !== "string" || !entry.command.trim())) {
    errors.push(`Step ${stepKey} MCP entry ${index + 1} requires command for stdio`);
  }
  if (transport === "acp" && (typeof entry.serverId !== "string" || !entry.serverId.trim())) {
    errors.push(`Step ${stepKey} MCP entry ${index + 1} requires serverId for acp`);
  }
  if (entry.args !== undefined && (!Array.isArray(entry.args) || entry.args.some((arg) => typeof arg !== "string"))) {
    errors.push(`Step ${stepKey} MCP entry ${index + 1} args must be a string array`);
  }
  if (entry.env !== undefined && !isStringMap(entry.env)) {
    errors.push(`Step ${stepKey} MCP entry ${index + 1} env must be a string map`);
  }
  if (entry.headers !== undefined && !isStringMap(entry.headers)) {
    errors.push(`Step ${stepKey} MCP entry ${index + 1} headers must be a string map`);
  }
  if (entry.cwd !== undefined && typeof entry.cwd !== "string") {
    errors.push(`Step ${stepKey} MCP entry ${index + 1} cwd must be a string`);
  }
  if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") {
    errors.push(`Step ${stepKey} MCP entry ${index + 1} enabled must be boolean`);
  }
  if (entry.timeout !== undefined && (typeof entry.timeout !== "number" || !Number.isFinite(entry.timeout) || entry.timeout <= 0)) {
    errors.push(`Step ${stepKey} MCP entry ${index + 1} timeout must be a positive number`);
  }
  if (entry.exposure !== undefined && (typeof entry.exposure !== "string" || !MCP_EXPOSURES.includes(entry.exposure as McpExposure))) {
    errors.push(`Step ${stepKey} MCP entry ${index + 1} has an unsupported exposure`);
  }
  if (entry.toolExposure !== undefined && !isStringRecord(entry.toolExposure)) {
    errors.push(`Step ${stepKey} MCP entry ${index + 1} toolExposure must be a string map`);
  } else if (isRecord(entry.toolExposure)) {
    for (const exposure of Object.values(entry.toolExposure)) {
      if (!MCP_EXPOSURES.includes(exposure as McpExposure)) {
        errors.push(`Step ${stepKey} MCP entry ${index + 1} has an unsupported tool exposure`);
        break;
      }
    }
  }
}

function validateSkillEntry(name: string, entry: SkillEntry, errors: string[]): void {
  if (!isSafeSkillName(name)) {
    errors.push(`Invalid skill name: ${name}`);
  }

  if (!entry.content?.trim() && !entry.source?.trim()) {
    errors.push(`Skill "${name}" must define content or source`);
  }

  if (entry.source && !isAllowedLocalSkillSourcePath(entry.source)) {
    errors.push(`Skill "${name}" source must be under ./skills/**/SKILL.md`);
  }

  if (entry.contentSha256) {
    if (!/^[a-f0-9]{64}$/.test(entry.contentSha256)) {
      errors.push(`Skill "${name}" contentSha256 must be a 64-char lowercase hex SHA-256`);
    } else if (!entry.content?.trim()) {
      errors.push(`Skill "${name}" defines contentSha256 but has no content`);
    } else if (hashContentSha256(entry.content) !== entry.contentSha256) {
      errors.push(`Skill "${name}" contentSha256 does not match content`);
    }
  }

  if (entry.upstream) {
    if (entry.upstream.repo !== undefined && (!entry.upstream.repo || typeof entry.upstream.repo !== "string")) {
      errors.push(`Skill "${name}" upstream.repo must be a non-empty string when present`);
    }
    if (entry.upstream.ref !== undefined && (!entry.upstream.ref || typeof entry.upstream.ref !== "string")) {
      errors.push(`Skill "${name}" upstream.ref must be a non-empty string when present`);
    }
    if (entry.upstream.path !== undefined && (!entry.upstream.path || typeof entry.upstream.path !== "string")) {
      errors.push(`Skill "${name}" upstream.path must be a non-empty string when present`);
    }
  }
}

function normalizeWorkflow(data: Partial<WorkflowDefinition>, source: string): WorkflowDefinition {
  if (!data.key || !data.title || !Array.isArray(data.steps)) {
    throw new Error(`Invalid workflow ${source}: key, title, and steps are required`);
  }

  return {
    key: data.key,
    title: data.title,
    description: data.description,
    objectives: data.objectives ?? [],
    inputSchema: data.inputSchema ?? {},
    outputSchema: data.outputSchema ?? {},
    defaultRetryPolicy: data.defaultRetryPolicy ?? { maxAttempts: 1 },
    skills: data.skills,
    steps: data.steps.map((s) => ({
      ...s,
      dependsOn: s.dependsOn ?? [],
      retryPolicy: s.retryPolicy ?? data.defaultRetryPolicy ?? { maxAttempts: 1 },
      validation: s.validation ?? { mode: "none", required: false, autoConfirm: true },
      taskSpec: s.taskSpec
        ? {
            ...s.taskSpec,
            adapterKey: resolveTaskAdapter(s.taskSpec.adapterKey as AdapterKey | undefined),
            init: {
              context: s.taskSpec.init?.context ?? {},
              skills: s.taskSpec.init?.skills ?? [],
              mcps: s.taskSpec.init?.mcps ?? [],
              systemPrompts: s.taskSpec.init?.systemPrompts ?? [],
              model: s.taskSpec.init?.model,
              stateFrom: s.taskSpec.init?.stateFrom,
            },
          }
        : undefined,
    })),
  };
}

function findDependencyCycle(def: WorkflowDefinition): string[] | null {
  const stepsByKey = new Map(def.steps.map((step) => [step.key, step]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const path: string[] = [];

  const visit = (stepKey: string): string[] | null => {
    if (visited.has(stepKey)) {
      return null;
    }

    const pathIndex = path.indexOf(stepKey);
    if (visiting.has(stepKey) && pathIndex >= 0) {
      return [...path.slice(pathIndex), stepKey];
    }

    const step = stepsByKey.get(stepKey);
    if (!step) {
      return null;
    }

    visiting.add(stepKey);
    path.push(stepKey);
    for (const dependency of step.dependsOn ?? []) {
      const cycle = visit(dependency);
      if (cycle) {
        return cycle;
      }
    }
    path.pop();
    visiting.delete(stepKey);
    visited.add(stepKey);
    return null;
  };

  for (const step of def.steps) {
    const cycle = visit(step.key);
    if (cycle) {
      return cycle;
    }
  }

  return null;
}

export function parseWorkflowMarkdown(filePath: string): WorkflowDefinition {
  const raw = fs.readFileSync(filePath, "utf-8");
  const parsed = matter(raw);
  const data = parsed.data as Partial<WorkflowDefinition>;

  return normalizeWorkflow(data, "markdown");
}

export function parseWorkflowJson(filePath: string): WorkflowDefinition {
  const raw = fs.readFileSync(filePath, "utf-8");
  const data = JSON.parse(raw) as Partial<WorkflowDefinition>;

  return normalizeWorkflow(data, "json");
}

export function parseWorkflowFile(filePath: string): WorkflowDefinition {
  const ext = path.extname(filePath).toLowerCase();

  if (ext === ".json") {
    return parseWorkflowJson(filePath);
  }

  return parseWorkflowMarkdown(filePath);
}

export function validateWorkflow(def: WorkflowDefinition): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();

  if (!def.key.trim()) {
    errors.push("Workflow key is required");
  }

  if (!def.title.trim()) {
    errors.push("Workflow title is required");
  }

  if (!Array.isArray(def.steps) || def.steps.length === 0) {
    errors.push("Workflow must define at least one step");
    return errors;
  }

  for (const [name, entry] of Object.entries(def.skills ?? {})) {
    validateSkillEntry(name, entry, errors);
  }

  for (const step of def.steps) {
    if (!step.key || !step.key.trim()) {
      errors.push("Each step must define a non-empty key");
      continue;
    }

    if (seen.has(step.key)) errors.push(`Duplicate step key: ${step.key}`);
    seen.add(step.key);

    if (!["task", "approval", "system"].includes(step.kind)) {
      errors.push(`Invalid step kind for ${step.key}: ${step.kind}`);
    }

    if (step.kind === "task" && !step.taskSpec) {
      errors.push(`Task step ${step.key} is missing taskSpec`);
    }

    if (step.kind === "approval" && !step.approvalSpec) {
      errors.push(`Approval step ${step.key} is missing approvalSpec`);
    }

    for (const dep of step.dependsOn ?? []) {
      if (!def.steps.some((s) => s.key === dep)) {
        errors.push(`Step ${step.key} depends on unknown step ${dep}`);
      }
    }

    const mcps = step.taskSpec?.init?.mcps;
    if (mcps !== undefined && !Array.isArray(mcps)) {
      errors.push(`Step ${step.key} mcps must be an array`);
    } else {
      for (const [index, mcp] of (mcps ?? []).entries()) {
        validateMcpEntry(mcp, step.key, index, errors);
      }
    }

    const stateFrom = step.taskSpec?.init?.stateFrom;
    if (Array.isArray(stateFrom)) {
      for (const entry of stateFrom) {
        if (typeof entry !== "string" || !def.steps.some((s) => s.key === entry)) {
          errors.push(`Step ${step.key} has stateFrom referencing unknown step ${entry}`);
        }
      }
    } else if (stateFrom !== undefined && stateFrom !== "all" && stateFrom !== "none") {
      errors.push(`Step ${step.key} has an invalid stateFrom value`);
    }

    const adapter = step.taskSpec?.adapterKey;
    if (adapter && !SUPPORTED_ADAPTERS.includes(adapter)) {
      errors.push(`Unsupported adapter for ${step.key}: ${adapter}`);
    }

    const mode = step.validation?.mode ?? step.approvalSpec?.validation?.mode;
    if (mode && !["none", "human", "external", "agent"].includes(mode)) {
      errors.push(`Invalid validation mode for ${step.key}: ${mode}`);
    }

    if (step.approvalSpec?.validation?.mode === "agent") {
      errors.push(`Approval step ${step.key} cannot use agent validation`);
    }

    if (step.validation?.mode === "agent" && step.validation.agent?.adapterKey) {
      const validatorAdapter = step.validation.agent.adapterKey;
      if (!SUPPORTED_ADAPTERS.includes(validatorAdapter)) {
        errors.push(`Unsupported validator adapter for ${step.key}: ${validatorAdapter}`);
      }
    }
  }

  const cycle = findDependencyCycle(def);
  if (cycle) {
    errors.push(`Circular dependency detected: ${cycle.join(" -> ")}`);
  }

  return errors;
}
