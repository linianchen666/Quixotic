import { OrchestratorMcpFailure, type ProjectId } from "@t3tools/contracts";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  isSensitiveWorkspacePath,
  resolveSandboxedWorkspacePath,
  sanitizeCommandEnv,
  WebMcpConnectorService,
} from "../../WebMcpConnectorService.ts";
import { WorkspaceToolkit } from "./tools.ts";

const MAX_READ_BYTES = 128 * 1024;
const MAX_WRITE_BYTES = 512 * 1024;
const MAX_DIFF_BYTES = 128 * 1024;
const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024;
const MAX_SEARCH_FILES_SCANNED = 2_500;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;

const SKIPPED_SEARCH_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "dist-electron",
  ".next",
  ".vite",
  ".vite-plus",
  "target",
  "__pycache__",
  ".venv",
]);

function invalidRequest(message: string) {
  return new OrchestratorMcpFailure({ code: "invalid_request", message });
}

function executionError(message: string) {
  return new OrchestratorMcpFailure({ code: "orchestration_error", message });
}

function looksBinary(buffer: Uint8Array): boolean {
  const sampleLength = Math.min(buffer.byteLength, 8_192);
  for (let index = 0; index < sampleLength; index += 1) {
    if (buffer[index] === 0) return true;
  }
  return false;
}

function truncateUtf8(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  return {
    text: Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8"),
    truncated: true,
  };
}

export const layer = McpToolAccess.toLayer(
  WorkspaceToolkit,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const pathApi = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const projects = yield* ProjectService.ProjectService;
    const connectorOption = yield* Effect.serviceOption(WebMcpConnectorService);
    const hostEnvOption = yield* Effect.serviceOption(HostProcess.Environment);
    const hostPlatformOption = yield* Effect.serviceOption(HostProcess.Platform);
    const getSanitizedEnv = () =>
      sanitizeCommandEnv(Option.isSome(hostEnvOption) ? hostEnvOption.value : process.env);

    const recordAudit = (entry: Parameters<WebMcpConnectorService["Service"]["recordAudit"]>[0]) =>
      Option.isSome(connectorOption) ? connectorOption.value.recordAudit(entry) : Effect.void;

    const resolveAuthorizedWorkspace = Effect.fn("WorkspaceHandlers.resolveAuthorizedWorkspace")(
      function* (projectId: ProjectId, allowedProjectIds: ReadonlySet<ProjectId>) {
        if (!allowedProjectIds.has(projectId)) {
          return yield* invalidRequest(
            `Project '${projectId}' is not authorized for Web MCP workspace access. Enable it in Settings → Connections → Web MCP Connector.`,
          );
        }
        const project = yield* projects
          .getById(projectId)
          .pipe(Effect.mapError(() => executionError("Could not look up project metadata.")));
        if (Option.isNone(project)) {
          return yield* invalidRequest(`Project '${projectId}' was not found.`);
        }
        return project.value;
      },
    );

    const audited = Effect.fn("WorkspaceHandlers.audited")(function* <A>(
      tool: string,
      projectId: ProjectId,
      summary: string,
      effect: Effect.Effect<A, OrchestratorMcpFailure>,
    ) {
      const startedAt = yield* Clock.currentTimeMillis;
      return yield* effect.pipe(
        Effect.tap(() =>
          Effect.flatMap(Clock.currentTimeMillis, (now) =>
            recordAudit({
              tool,
              projectId,
              summary,
              outcome: "ok",
              durationMs: now - startedAt,
            }),
          ),
        ),
        Effect.tapError((error) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) =>
            recordAudit({
              tool,
              projectId,
              summary: `${summary}: ${error.message}`,
              outcome: error.code === "invalid_request" ? "denied" : "error",
              durationMs: now - startedAt,
            }),
          ),
        ),
      );
    });

    const sandboxPath = (
      workspaceRoot: string,
      requestedPath?: string,
      options?: { readonly mustExist?: boolean },
    ) =>
      resolveSandboxedWorkspacePath(workspaceRoot, requestedPath, options).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathApi),
        Effect.mapError((error) => invalidRequest(error.message)),
      );

    const spawnCaptured = Effect.fn("WorkspaceHandlers.spawnCaptured")(function* (input: {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly cwd: string;
      readonly timeoutMs: number;
      readonly maxOutputBytes: number;
    }) {
      const exec = Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner.spawn(
            ChildProcess.make(input.command, [...input.args], {
              cwd: input.cwd,
              env: getSanitizedEnv(),
              extendEnv: false,
              shell: false,
              stdin: "ignore",
            }),
          );
          const [out, err, exitCode] = yield* Effect.all(
            [
              collectUint8StreamText({ stream: child.stdout, maxBytes: input.maxOutputBytes }),
              collectUint8StreamText({ stream: child.stderr, maxBytes: input.maxOutputBytes }),
              child.exitCode,
            ],
            { concurrency: "unbounded" },
          );
          return {
            exitCode: Number(exitCode) as number | null,
            timedOut: false,
            truncated: out.truncated || err.truncated,
            stdout: out.text,
            stderr: err.text,
          };
        }),
      );
      const outcome = yield* exec.pipe(
        Effect.timeoutOption(Duration.millis(input.timeoutMs)),
        Effect.mapError((error) =>
          executionError(error instanceof Error ? error.message : String(error)),
        ),
      );
      if (Option.isNone(outcome)) {
        return {
          exitCode: null,
          timedOut: true,
          truncated: false,
          stdout: "",
          stderr: `Command timed out after ${Math.round(input.timeoutMs / 1000)}s.`,
        };
      }
      return outcome.value;
    });

    return {
      workspace_list_directory: McpToolAccess.webMcpWorkspace("l2_read", (params, webMcp) =>
        audited(
          "workspace_list_directory",
          params.projectId,
          params.path ? `list ${params.path}` : "list .",
          Effect.gen(function* () {
            const project = yield* resolveAuthorizedWorkspace(
              params.projectId,
              webMcp.allowedProjectIds,
            );
            const target = yield* sandboxPath(project.workspaceRoot, params.path, {
              mustExist: true,
            });
            const stat = yield* fs
              .stat(target.absolutePath)
              .pipe(Effect.mapError(() => invalidRequest("Could not stat directory.")));
            if (stat.type !== "Directory") {
              return yield* invalidRequest(`Not a directory: ${target.relativePath || "."}`);
            }
            const names = (yield* fs
              .readDirectory(target.absolutePath)
              .pipe(Effect.mapError(() => invalidRequest("Could not list directory.")))).toSorted(
              (left, right) => left.localeCompare(right),
            );
            const maxEntries = params.maxEntries ?? 200;
            const entries: Array<{
              readonly name: string;
              readonly path: string;
              readonly kind: "file" | "directory" | "symlink" | "other";
              readonly sizeBytes?: number;
            }> = [];
            let truncated = false;
            for (const name of names) {
              const rel = target.relativePath ? `${target.relativePath}/${name}` : name;
              const abs = pathApi.join(target.absolutePath, name);
              if (isSensitiveWorkspacePath(rel, abs)) continue;
              if (entries.length >= maxEntries) {
                truncated = true;
                break;
              }
              const info = yield* fs.lstat(abs).pipe(Effect.option);
              const kind = Option.isNone(info)
                ? "other"
                : info.value.type === "Directory"
                  ? "directory"
                  : info.value.type === "File"
                    ? "file"
                    : info.value.type === "SymbolicLink"
                      ? "symlink"
                      : "other";
              const sizeBytes =
                kind === "file" && Option.isSome(info) ? Number(info.value.size) : undefined;
              entries.push({
                name,
                path: rel,
                kind,
                ...(sizeBytes === undefined ? {} : { sizeBytes }),
              });
            }
            return {
              projectId: params.projectId,
              path: target.relativePath || ".",
              entries,
              truncated,
            };
          }),
        ),
      ),

      workspace_read_file: McpToolAccess.webMcpWorkspace("l2_read", (params, webMcp) =>
        audited(
          "workspace_read_file",
          params.projectId,
          `read ${params.path}`,
          Effect.gen(function* () {
            const project = yield* resolveAuthorizedWorkspace(
              params.projectId,
              webMcp.allowedProjectIds,
            );
            const target = yield* sandboxPath(project.workspaceRoot, params.path, {
              mustExist: true,
            });
            const stat = yield* fs
              .stat(target.absolutePath)
              .pipe(Effect.mapError(() => invalidRequest(`Could not stat ${target.relativePath}`)));
            if (stat.type !== "File") {
              return yield* invalidRequest(`Not a file: ${target.relativePath}`);
            }
            const buffer = yield* fs
              .readFile(target.absolutePath)
              .pipe(Effect.mapError(() => invalidRequest(`Could not read ${target.relativePath}`)));
            if (looksBinary(buffer)) {
              return yield* invalidRequest(`Refusing to read binary file: ${target.relativePath}`);
            }
            const text = new TextDecoder().decode(buffer);
            const lines = text.split(/\r?\n/u);
            const totalLines = lines.length;
            const startLine = Math.min(Math.max(1, params.startLine ?? 1), totalLines);
            const endLine = Math.min(Math.max(startLine, params.endLine ?? totalLines), totalLines);
            const slice = lines.slice(startLine - 1, endLine).join("\n");
            const bounded = truncateUtf8(slice, MAX_READ_BYTES);
            return {
              projectId: params.projectId,
              path: target.relativePath,
              startLine,
              endLine,
              totalLines,
              truncated: bounded.truncated,
              content: bounded.text,
            };
          }),
        ),
      ),

      workspace_search_files: McpToolAccess.webMcpWorkspace("l2_read", (params, webMcp) =>
        audited(
          "workspace_search_files",
          params.projectId,
          `search "${params.query.slice(0, 60)}"`,
          Effect.gen(function* () {
            const needle = params.query.trim();
            if (needle.length === 0) {
              return yield* invalidRequest("Search query must not be empty.");
            }
            const project = yield* resolveAuthorizedWorkspace(
              params.projectId,
              webMcp.allowedProjectIds,
            );
            const target = yield* sandboxPath(project.workspaceRoot, params.path, {
              mustExist: true,
            });
            const maxResults = params.maxResults ?? 50;
            const lowerNeedle = needle.toLowerCase();
            const decoder = new TextDecoder();

            const matches: Array<{
              readonly path: string;
              readonly line: number;
              readonly text: string;
            }> = [];
            let filesScanned = 0;
            let truncated = false;
            const queue: Array<{ readonly abs: string; readonly rel: string }> = [
              { abs: target.absolutePath, rel: target.relativePath },
            ];

            while (queue.length > 0 && !truncated) {
              const current = queue.shift()!;
              const info = yield* fs.lstat(current.abs).pipe(Effect.option);
              if (Option.isNone(info) || info.value.type === "SymbolicLink") continue;
              if (info.value.type === "Directory") {
                const base = pathApi.basename(current.abs);
                if (current.rel !== "" && SKIPPED_SEARCH_DIRS.has(base)) continue;
                const names = yield* fs
                  .readDirectory(current.abs)
                  .pipe(Effect.orElseSucceed(() => [] as Array<string>));
                names.sort((a, b) => a.localeCompare(b));
                for (const name of names) {
                  const rel = current.rel ? `${current.rel}/${name}` : name;
                  const abs = pathApi.join(current.abs, name);
                  if (isSensitiveWorkspacePath(rel, abs)) continue;
                  if (SKIPPED_SEARCH_DIRS.has(name)) continue;
                  queue.push({ abs, rel });
                }
                continue;
              }
              if (info.value.type !== "File" || Number(info.value.size) > MAX_SEARCH_FILE_BYTES) {
                continue;
              }
              if (filesScanned >= MAX_SEARCH_FILES_SCANNED) {
                truncated = true;
                break;
              }
              filesScanned += 1;
              const bufOption = yield* fs.readFile(current.abs).pipe(Effect.option);
              if (Option.isNone(bufOption) || looksBinary(bufOption.value)) continue;
              const lines = decoder.decode(bufOption.value).split(/\r?\n/u);
              for (let idx = 0; idx < lines.length; idx += 1) {
                const lineText = lines[idx]!;
                if (!lineText.toLowerCase().includes(lowerNeedle)) continue;
                matches.push({
                  path: current.rel,
                  line: idx + 1,
                  text: lineText.slice(0, 300),
                });
                if (matches.length >= maxResults) {
                  truncated = true;
                  break;
                }
              }
            }

            return {
              projectId: params.projectId,
              query: needle,
              matches,
              truncated,
            };
          }),
        ),
      ),

      workspace_git_status: McpToolAccess.webMcpWorkspace("l2_read", (params, webMcp) =>
        audited(
          "workspace_git_status",
          params.projectId,
          "git status",
          Effect.gen(function* () {
            const project = yield* resolveAuthorizedWorkspace(
              params.projectId,
              webMcp.allowedProjectIds,
            );
            const target = yield* sandboxPath(project.workspaceRoot, ".", { mustExist: true });
            const result = yield* spawnCaptured({
              command: "git",
              args: ["status", "--short", "--branch"],
              cwd: target.realWorkspaceRoot,
              timeoutMs: 15_000,
              maxOutputBytes: MAX_DIFF_BYTES,
            });
            if (result.exitCode !== 0) {
              return yield* executionError(result.stderr.trim() || "git status failed.");
            }
            return {
              projectId: params.projectId,
              output: result.stdout.trimEnd(),
            };
          }),
        ),
      ),

      workspace_git_diff: McpToolAccess.webMcpWorkspace("l2_read", (params, webMcp) =>
        audited(
          "workspace_git_diff",
          params.projectId,
          params.path ? `git diff ${params.path}` : "git diff",
          Effect.gen(function* () {
            const project = yield* resolveAuthorizedWorkspace(
              params.projectId,
              webMcp.allowedProjectIds,
            );
            const target = yield* sandboxPath(project.workspaceRoot, params.path ?? ".", {
              mustExist: Boolean(params.path),
            });
            const args = ["diff"];
            if (params.staged) args.push("--cached");
            if (params.statOnly) args.push("--stat");
            if (params.path && target.relativePath) args.push("--", target.relativePath);
            const result = yield* spawnCaptured({
              command: "git",
              args,
              cwd: target.realWorkspaceRoot,
              timeoutMs: 15_000,
              maxOutputBytes: MAX_DIFF_BYTES,
            });
            if (result.exitCode !== 0) {
              return yield* executionError(result.stderr.trim() || "git diff failed.");
            }
            return {
              projectId: params.projectId,
              truncated: result.truncated,
              output: result.stdout,
            };
          }),
        ),
      ),

      workspace_write_file: McpToolAccess.webMcpWorkspace("l3_write_exec", (params, webMcp) =>
        audited(
          "workspace_write_file",
          params.projectId,
          `write ${params.path}`,
          Effect.gen(function* () {
            const bytes = Buffer.byteLength(params.content, "utf8");
            if (bytes > MAX_WRITE_BYTES) {
              return yield* invalidRequest(
                `Content exceeds maximum allowed size (${MAX_WRITE_BYTES} bytes).`,
              );
            }
            const project = yield* resolveAuthorizedWorkspace(
              params.projectId,
              webMcp.allowedProjectIds,
            );
            const target = yield* sandboxPath(project.workspaceRoot, params.path, {
              mustExist: false,
            });
            if (target.relativePath.length === 0) {
              return yield* invalidRequest("Path must point to a file, not the project root.");
            }
            yield* fs
              .makeDirectory(pathApi.dirname(target.absolutePath), { recursive: true })
              .pipe(Effect.mapError(() => invalidRequest("Could not create parent directory.")));
            yield* sandboxPath(project.workspaceRoot, params.path, { mustExist: false });
            yield* fs
              .writeFileString(target.absolutePath, params.content)
              .pipe(
                Effect.mapError(() => invalidRequest(`Could not write ${target.relativePath}`)),
              );
            return {
              projectId: params.projectId,
              path: target.relativePath,
              bytesWritten: bytes,
            };
          }),
        ),
      ),

      workspace_edit_file: McpToolAccess.webMcpWorkspace("l3_write_exec", (params, webMcp) =>
        audited(
          "workspace_edit_file",
          params.projectId,
          `edit ${params.path}`,
          Effect.gen(function* () {
            if (params.target.length === 0) {
              return yield* invalidRequest("target must not be empty.");
            }
            const project = yield* resolveAuthorizedWorkspace(
              params.projectId,
              webMcp.allowedProjectIds,
            );
            const target = yield* sandboxPath(project.workspaceRoot, params.path, {
              mustExist: true,
            });
            const buffer = yield* fs
              .readFile(target.absolutePath)
              .pipe(Effect.mapError(() => invalidRequest(`Could not read ${target.relativePath}`)));
            if (looksBinary(buffer)) {
              return yield* invalidRequest(`Refusing to edit binary file: ${target.relativePath}`);
            }
            const current = new TextDecoder().decode(buffer);
            const parts = current.split(params.target);
            const matches = parts.length - 1;
            if (matches === 0) {
              return yield* invalidRequest(`Target snippet not found in ${target.relativePath}.`);
            }
            if (matches > 1 && !params.replaceAll) {
              return yield* invalidRequest(
                `Target snippet matched ${matches} times in ${target.relativePath}; pass more context or set replaceAll=true.`,
              );
            }
            const updated = params.replaceAll
              ? parts.join(params.replacement)
              : current.replace(params.target, params.replacement);
            if (Buffer.byteLength(updated, "utf8") > MAX_WRITE_BYTES) {
              return yield* invalidRequest(
                `Edited file exceeds maximum allowed size (${MAX_WRITE_BYTES} bytes).`,
              );
            }
            yield* fs
              .writeFileString(target.absolutePath, updated)
              .pipe(
                Effect.mapError(() => invalidRequest(`Could not write ${target.relativePath}`)),
              );
            return {
              projectId: params.projectId,
              path: target.relativePath,
              replacements: params.replaceAll ? matches : 1,
            };
          }),
        ),
      ),

      workspace_run_command: McpToolAccess.webMcpWorkspace("l3_write_exec", (params, webMcp) =>
        audited(
          "workspace_run_command",
          params.projectId,
          `run ${params.command.slice(0, 80)}`,
          Effect.gen(function* () {
            const command = params.command.trim();
            if (command.length === 0) {
              return yield* invalidRequest("command must not be empty.");
            }
            const project = yield* resolveAuthorizedWorkspace(
              params.projectId,
              webMcp.allowedProjectIds,
            );
            const target = yield* sandboxPath(project.workspaceRoot, params.subdir ?? ".", {
              mustExist: true,
            });
            const stat = yield* fs
              .stat(target.absolutePath)
              .pipe(Effect.mapError(() => invalidRequest("Working directory does not exist.")));
            if (stat.type !== "Directory") {
              return yield* invalidRequest(
                `Working directory is not a folder: ${target.relativePath}`,
              );
            }
            const isWindows = Option.getOrElse(hostPlatformOption, () => "linux") === "win32";
            const shellCmd = isWindows ? getSanitizedEnv().ComSpec || "cmd.exe" : "/bin/sh";
            const shellArgs = isWindows ? ["/d", "/s", "/c", command] : ["-lc", command];
            const result = yield* spawnCaptured({
              command: shellCmd,
              args: shellArgs,
              cwd: target.absolutePath,
              timeoutMs: (params.timeoutSeconds ?? 30) * 1000,
              maxOutputBytes: MAX_COMMAND_OUTPUT_BYTES,
            });
            return {
              projectId: params.projectId,
              cwd: target.relativePath || ".",
              ...result,
            };
          }),
        ),
      ),
    };
  }),
);
