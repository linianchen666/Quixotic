// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off -- Supervised Node child-process manager for external plugin sidecars outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";

import type { PluginLogger, PluginSidecarHandle, PluginSidecarSpec } from "./contract.ts";

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESTARTS = 5;
const STOP_GRACE_MS = 3_000;
const HEALTHY_RESET_MS = 60_000;
const MAX_RECENT_LOGS = 80;
const BACKOFF_SCHEDULE_MS = [1_000, 2_000, 5_000, 15_000] as const;

function appendLogLines(buffer: Array<string>, chunk: Buffer | string): ReadonlyArray<string> {
  const lines = String(chunk)
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
  for (const line of lines) {
    buffer.push(line);
    if (buffer.length > MAX_RECENT_LOGS) {
      buffer.shift();
    }
  }
  return lines;
}

async function terminateChildProcess(child: NodeChildProcess.ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolve();
    };
    const killTimer = setTimeout(() => {
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      } catch {
        // Process already exited.
      }
      finish();
    }, STOP_GRACE_MS);

    child.once("exit", finish);
    child.once("close", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
    }
  });
}

interface SpawnAttemptResult {
  readonly child: NodeChildProcess.ChildProcess;
  readonly matchedLine: string | null;
  readonly readyMatch: ReadonlyArray<string> | null;
}

function spawnOnce(
  spec: PluginSidecarSpec,
  logBuffer: Array<string>,
  isStopping: () => boolean,
): Promise<SpawnAttemptResult> {
  return new Promise<SpawnAttemptResult>((resolve, reject) => {
    const child = NodeChildProcess.spawn(spec.command, [...(spec.args ?? [])], {
      cwd: spec.cwd,
      env: spec.env ? { ...process.env, ...spec.env } : process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const timeoutMs = spec.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const failAndKill = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      void terminateChildProcess(child).finally(() => reject(err));
    };

    if (spec.readyPattern) {
      timer = setTimeout(() => {
        const tail = logBuffer.slice(-8).join(" | ");
        failAndKill(
          new Error(
            `Sidecar startup timed out after ${timeoutMs}ms waiting for readiness pattern.${tail ? ` Recent logs: ${tail}` : ""}`,
          ),
        );
      }, timeoutMs);
    }

    const inspectLines = (lines: ReadonlyArray<string>) => {
      if (settled || !spec.readyPattern) return;
      for (const line of lines) {
        const match = spec.readyPattern.exec(line);
        if (match) {
          settled = true;
          cleanup();
          resolve({
            child,
            matchedLine: line,
            readyMatch: [...match],
          });
          return;
        }
      }
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const lines = appendLogLines(logBuffer, chunk);
      inspectLines(lines);
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const lines = appendLogLines(logBuffer, chunk);
      inspectLines(lines);
    });

    child.once("error", (err) => {
      failAndKill(new Error(`Failed to spawn sidecar '${spec.command}': ${err.message}`));
    });

    child.once("exit", (code, signal) => {
      if (!settled) {
        if (isStopping()) {
          settled = true;
          cleanup();
          reject(new Error("Sidecar stopped during startup."));
          return;
        }
        const tail = logBuffer.slice(-8).join(" | ");
        failAndKill(
          new Error(
            `Sidecar exited before becoming ready (code=${code ?? "null"}, signal=${signal ?? "null"}).${tail ? ` Recent logs: ${tail}` : ""}`,
          ),
        );
      }
    });

    if (child.stdin) {
      child.stdin.on("error", () => {
        // Child may exit before consuming stdin; exit listener handles failure reporting.
      });
      if (spec.stdinText !== undefined) {
        child.stdin.write(spec.stdinText);
      }
      child.stdin.end();
    }

    if (!spec.readyPattern) {
      queueMicrotask(() => {
        if (!settled && child.exitCode === null && child.signalCode === null) {
          settled = true;
          cleanup();
          resolve({ child, matchedLine: null, readyMatch: null });
        }
      });
    }
  });
}

export async function spawnSupervisedSidecar(
  spec: PluginSidecarSpec,
  logger: PluginLogger,
): Promise<PluginSidecarHandle> {
  const recentLogsBuffer: Array<string> = [];
  let stopping = false;
  let activeChild: NodeChildProcess.ChildProcess | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let consecutiveFailures = 0;

  const first = await spawnOnce(spec, recentLogsBuffer, () => stopping);
  activeChild = first.child;

  const attachLifecycle = (child: NodeChildProcess.ChildProcess) => {
    const startedAt = Date.now();
    child.once("exit", (code, signal) => {
      if (stopping) return;
      if (Date.now() - startedAt >= HEALTHY_RESET_MS) {
        consecutiveFailures = 0;
      }
      consecutiveFailures += 1;
      const snapshotLogs = [...recentLogsBuffer];
      logger.warn("Plugin sidecar exited unexpectedly", {
        command: spec.command,
        code,
        signal,
        consecutiveFailures,
      });
      spec.onCrash?.({ code, signal, recentLogs: snapshotLogs });

      const maxRestarts = spec.maxRestarts ?? DEFAULT_MAX_RESTARTS;
      if (!spec.restartOnCrash || consecutiveFailures > maxRestarts) {
        return;
      }
      const delayMs =
        BACKOFF_SCHEDULE_MS[Math.min(consecutiveFailures - 1, BACKOFF_SCHEDULE_MS.length - 1)]!;
      restartTimer = setTimeout(() => {
        if (stopping) return;
        void spawnOnce(spec, recentLogsBuffer, () => stopping)
          .then((next) => {
            if (stopping) {
              void terminateChildProcess(next.child);
              return;
            }
            activeChild = next.child;
            attachLifecycle(next.child);
            void Promise.resolve(
              spec.onRestart?.({
                matchedLine: next.matchedLine,
                readyMatch: next.readyMatch,
              }),
            ).catch((error) => {
              logger.error("Plugin sidecar onRestart handler failed", {
                command: spec.command,
                error: error instanceof Error ? error.message : String(error),
              });
            });
          })
          .catch((error) => {
            logger.error("Plugin sidecar restart failed", {
              command: spec.command,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      }, delayMs);
    });
  };

  attachLifecycle(first.child);

  return {
    get pid() {
      return activeChild?.pid;
    },
    matchedLine: first.matchedLine,
    readyMatch: first.readyMatch,
    recentLogs: () => [...recentLogsBuffer],
    stop: async () => {
      stopping = true;
      if (restartTimer !== null) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      const child = activeChild;
      activeChild = null;
      if (child) {
        await terminateChildProcess(child);
      }
    },
  };
}
