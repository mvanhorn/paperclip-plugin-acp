import { spawn, type ChildProcess } from "node:child_process";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { getAgent } from "./agents.js";
import { updateSession } from "./session-manager.js";
import type { AcpSession, AcpOutputEvent, AcpPlanEntry } from "./types.js";
import { METRIC_NAMES } from "./constants.js";

const activeProcesses = new Map<string, ChildProcess>();

export async function spawnAgent(
  ctx: PluginContext,
  session: AcpSession,
  onOutput: (event: AcpOutputEvent) => void,
  initialPrompt?: string,
): Promise<void> {
  const agent = getAgent(session.agentId);
  if (!agent) {
    await updateSession(ctx, session.sessionId, { state: "error" });
    onOutput({
      sessionId: session.sessionId,
      type: "error",
      error: `Unknown agent: ${session.agentId}`,
    });
    return;
  }

  // Resolve args based on session mode. Agents that declare `oneshotArgs`
  // get spawned in non-interactive one-shot mode when `session.mode === "oneshot"`;
  // stdin is closed right after the prompt so the child exits on its own.
  const isOneshot = session.mode === "oneshot" && Array.isArray(agent.oneshotArgs);
  const spawnArgs = isOneshot ? [...agent.oneshotArgs!, ...agent.args] : agent.args;

  ctx.logger.info("Spawning ACP agent", {
    sessionId: session.sessionId,
    agent: agent.id,
    cwd: session.cwd,
    mode: session.mode,
    oneshot: isOneshot,
  });

  try {
    const child = spawn(agent.command, spawnArgs, {
      cwd: session.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, TERM: "dumb" },
    });

    activeProcesses.set(session.sessionId, child);
    await updateSession(ctx, session.sessionId, {
      state: "active",
      pid: child.pid,
    });
    await ctx.metrics.write(METRIC_NAMES.sessionsSpawned, 1);

    let outputBuffer = "";
    // Aggregated raw stdout, stored on close for oneshot mode so callers
    // that don't subscribe to the event stream can still retrieve the
    // final result via `acp_result`.
    const oneshotBuffer: string[] = [];

    child.stdout?.on("data", (data: Buffer) => {
      outputBuffer += data.toString();

      // Process complete lines (NDJSON)
      const lines = outputBuffer.split("\n");
      outputBuffer = lines.pop() ?? "";

      for (const line of lines) {
        if (!line.trim()) continue;
        if (isOneshot) oneshotBuffer.push(line);
        try {
          const msg = JSON.parse(line);
          handleAgentMessage(ctx, session.sessionId, msg, onOutput);
        } catch {
          // Plain text output from agent
          onOutput({
            sessionId: session.sessionId,
            type: "text",
            text: line,
          });
        }
      }
    });

    child.stderr?.on("data", (data: Buffer) => {
      const text = data.toString();
      ctx.logger.warn("Agent stderr", {
        sessionId: session.sessionId,
        text: text.slice(0, 500),
      });
    });

    child.on("close", async (code: number | null) => {
      activeProcesses.delete(session.sessionId);
      const finalState = code === 0 ? "closed" : "error";
      // Flush any trailing non-terminated line so it isn't lost.
      if (isOneshot && outputBuffer.trim().length > 0) {
        oneshotBuffer.push(outputBuffer);
        outputBuffer = "";
      }
      const update: Partial<AcpSession> = { state: finalState };
      if (isOneshot) {
        update.finalOutput = oneshotBuffer.join("\n");
        update.exitCode = code ?? null;
      }
      await updateSession(ctx, session.sessionId, update);

      onOutput({
        sessionId: session.sessionId,
        type: "done",
        text: `Agent exited with code ${code}`,
      });

      if (finalState === "closed") {
        await ctx.metrics.write(METRIC_NAMES.sessionsClosed, 1);
      } else {
        await ctx.metrics.write(METRIC_NAMES.spawnErrors, 1);
      }
    });

    child.on("error", async (err: Error) => {
      activeProcesses.delete(session.sessionId);
      await updateSession(ctx, session.sessionId, { state: "error" });
      await ctx.metrics.write(METRIC_NAMES.spawnErrors, 1);

      onOutput({
        sessionId: session.sessionId,
        type: "error",
        error: `Failed to spawn ${agent.displayName}: ${err.message}`,
      });
    });

    // In one-shot mode, deliver the prompt via stdin and close stdin so the
    // child process finishes on its own. The `close` handler above will then
    // mark the session as `closed` and emit the `done` event.
    if (isOneshot && child.stdin?.writable) {
      if (initialPrompt) {
        child.stdin.write(initialPrompt);
        await ctx.metrics.write(METRIC_NAMES.promptsSent, 1);
      }
      child.stdin.end();
    }
  } catch (err) {
    await updateSession(ctx, session.sessionId, { state: "error" });
    await ctx.metrics.write(METRIC_NAMES.spawnErrors, 1);

    onOutput({
      sessionId: session.sessionId,
      type: "error",
      error: `Spawn failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

export async function sendPrompt(
  ctx: PluginContext,
  sessionId: string,
  text: string,
): Promise<boolean> {
  const child = activeProcesses.get(sessionId);
  if (!child || !child.stdin?.writable) {
    ctx.logger.warn("Cannot send prompt - no active process", { sessionId });
    return false;
  }

  try {
    child.stdin.write(text + "\n");
    await updateSession(ctx, sessionId, { lastActivityAt: Date.now() });
    await ctx.metrics.write(METRIC_NAMES.promptsSent, 1);
    return true;
  } catch (err) {
    ctx.logger.error("Failed to send prompt", {
      sessionId,
      error: String(err),
    });
    return false;
  }
}

export function cancelSession(sessionId: string): boolean {
  const child = activeProcesses.get(sessionId);
  if (!child) return false;

  child.kill("SIGINT");
  return true;
}

export function killSession(sessionId: string): boolean {
  const child = activeProcesses.get(sessionId);
  if (!child) return false;

  child.kill("SIGTERM");
  activeProcesses.delete(sessionId);
  return true;
}

export function getActiveSessionIds(): string[] {
  return Array.from(activeProcesses.keys());
}

function handleAgentMessage(
  ctx: PluginContext,
  sessionId: string,
  msg: Record<string, unknown>,
  onOutput: (event: AcpOutputEvent) => void,
): void {
  // Handle ACP JSON-RPC messages
  const method = msg.method as string | undefined;

  if (method === "session/update") {
    const params = msg.params;
    if (!isRecord(params)) return;

    let emitted = false;
    const emitOutput = (event: AcpOutputEvent): void => {
      emitted = true;
      onOutput(event);
    };

    const update = params.update;
    if (isRecord(update)) {
      const updateType = update.sessionUpdate;

      if (updateType === "agent_message_chunk" && isRecord(update.content)) {
        if (
          update.content.type === "text" &&
          typeof update.content.text === "string"
        ) {
          emitOutput({
            sessionId,
            type: "text",
            text: update.content.text,
          });
        } else if (typeof update.content.type === "string") {
          ctx.logger.debug("Skipping non-text ACP content block", {
            sessionId,
            contentType: update.content.type,
          });
        }
      } else if (updateType === "tool_call") {
        const toolCallId = getToolCallId(update);
        const toolStatus = getToolStatus(update);
        emitOutput({
          sessionId,
          type: "tool_call",
          ...(toolCallId ? { toolCallId } : {}),
          toolName: getToolName(update),
          toolInput: serializeAcpValue(update.rawInput),
          ...(toolStatus ? { toolStatus } : {}),
        });
      } else if (updateType === "tool_call_update") {
        const hasRawOutput =
          Object.prototype.hasOwnProperty.call(update, "rawOutput") &&
          update.rawOutput !== undefined;
        const hasContent =
          Array.isArray(update.content) && update.content.length > 0;
        const toolStatus = getToolStatus(update);
        const isTerminalStatus =
          toolStatus === "completed" || toolStatus === "failed";

        if (hasRawOutput || hasContent || isTerminalStatus) {
          const toolOutput = hasRawOutput
            ? serializeAcpValue(update.rawOutput)
            : hasContent
              ? JSON.stringify(update.content)
              : undefined;
          if (toolOutput !== undefined || isTerminalStatus) {
            const toolCallId = getToolCallId(update);
            emitOutput({
              sessionId,
              type: "tool_result",
              ...(toolCallId ? { toolCallId } : {}),
              toolName: getToolName(update),
              ...(toolOutput !== undefined ? { toolOutput } : {}),
              ...(toolStatus ? { toolStatus } : {}),
            });
          }
        }
      } else if (updateType === "plan" && Array.isArray(update.entries)) {
        const planEntries = parsePlanEntries(update.entries);
        if (update.entries.length === 0 || planEntries.length > 0) {
          emitOutput({
            sessionId,
            type: "plan",
            planEntries,
          });
        }
      }
    } else {
      const updateType = params.type as string | undefined;
      const toolCallId = getToolCallId(params);

      if (updateType === "text") {
        emitOutput({
          sessionId,
          type: "text",
          text: params.text as string,
        });
      } else if (updateType === "tool_call") {
        emitOutput({
          sessionId,
          type: "tool_call",
          ...(toolCallId ? { toolCallId } : {}),
          toolName: params.name as string,
          toolInput: JSON.stringify(params.input),
        });
      } else if (updateType === "tool_result") {
        emitOutput({
          sessionId,
          type: "tool_result",
          ...(toolCallId ? { toolCallId } : {}),
          toolName: params.name as string,
          toolOutput: params.output as string,
        });
      }
    }

    if (emitted) {
      ctx.metrics.write(METRIC_NAMES.outputsReceived, 1).catch(() => {});
    }
    return;
  }

  // Fallback: treat as text
  if (msg.result || msg.content) {
    onOutput({
      sessionId,
      type: "text",
      text: JSON.stringify(msg.result ?? msg.content),
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getToolName(update: Record<string, unknown>): string | undefined {
  if (typeof update.name === "string") return update.name;
  if (typeof update.title === "string") return update.title;
  return undefined;
}

function getToolCallId(update: Record<string, unknown>): string | undefined {
  return typeof update.toolCallId === "string" && update.toolCallId.length > 0
    ? update.toolCallId
    : undefined;
}

function getToolStatus(update: Record<string, unknown>): string | undefined {
  return typeof update.status === "string" && update.status.length > 0
    ? update.status
    : undefined;
}

function parsePlanEntries(rawEntries: unknown[]): AcpPlanEntry[] {
  const entries: AcpPlanEntry[] = [];
  for (const item of rawEntries) {
    if (!isRecord(item) || typeof item.content !== "string") continue;
    entries.push({
      content: item.content,
      ...(typeof item.priority === "string" ? { priority: item.priority } : {}),
      ...(typeof item.status === "string" ? { status: item.status } : {}),
    });
  }
  return entries;
}

function serializeAcpValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value;
  return JSON.stringify(value);
}
