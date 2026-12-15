import { OrchestratorMcpFailure, ProjectId } from "@t3tools/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import * as McpInvocationContext from "../../McpInvocationContext.ts";

const onlyL2 = McpInvocationContext.onlyForWebMcpLevel("l2_read");
const onlyL3 = McpInvocationContext.onlyForWebMcpLevel("l3_write_exec");

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [McpInvocationContext.McpInvocationContext],
};

const WorkspaceDirectoryEntry = Schema.Struct({
  name: Schema.String,
  path: Schema.String,
  kind: Schema.Literals(["file", "directory", "symlink", "other"]),
  sizeBytes: Schema.optionalKey(Schema.Number),
});

const WorkspaceListDirectoryTool = Tool.make("workspace_list_directory", {
  ...shared,
  description:
    "List files and folders inside an authorized Quixotic project workspace (L2 read access). Sensitive credential files are omitted.",
  parameters: Schema.Struct({
    projectId: ProjectId.annotate({
      description: "Authorized project ID from t3_project_list.",
    }),
    path: Schema.optionalKey(
      Schema.String.annotate({
        description: "Optional relative path inside the project root (defaults to project root).",
      }),
    ),
    maxEntries: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 })).annotate({
        description: "Maximum entries to return (default 200, max 500).",
      }),
    ),
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    path: Schema.String,
    entries: Schema.Array(WorkspaceDirectoryEntry),
    truncated: Schema.Boolean,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, onlyL2);

const WorkspaceReadFileTool = Tool.make("workspace_read_file", {
  ...shared,
  description:
    "Read a UTF-8 text file inside an authorized Quixotic project workspace (L2 read access). Supports optional 1-based line ranges; sensitive files are blocked.",
  parameters: Schema.Struct({
    projectId: ProjectId,
    path: Schema.String.annotate({
      description: "Relative path to the file inside the project workspace.",
    }),
    startLine: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description: "1-based inclusive start line.",
      }),
    ),
    endLine: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description: "1-based inclusive end line.",
      }),
    ),
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    path: Schema.String,
    startLine: Schema.Number,
    endLine: Schema.Number,
    totalLines: Schema.Number,
    truncated: Schema.Boolean,
    content: Schema.String,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, onlyL2);

const WorkspaceSearchMatch = Schema.Struct({
  path: Schema.String,
  line: Schema.Number,
  text: Schema.String,
});

const WorkspaceSearchFilesTool = Tool.make("workspace_search_files", {
  ...shared,
  description:
    "Search text across files inside an authorized Quixotic project workspace (L2 read access). Skips .git, node_modules, binary files, and sensitive files.",
  parameters: Schema.Struct({
    projectId: ProjectId,
    query: Schema.String.annotate({
      description: "Case-insensitive text substring to search for.",
    }),
    path: Schema.optionalKey(
      Schema.String.annotate({
        description: "Optional relative subdirectory to restrict search.",
      }),
    ),
    maxResults: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })).annotate({
        description: "Maximum matching lines to return (default 50, max 200).",
      }),
    ),
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    query: Schema.String,
    matches: Schema.Array(WorkspaceSearchMatch),
    truncated: Schema.Boolean,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, onlyL2);

const WorkspaceGitStatusTool = Tool.make("workspace_git_status", {
  ...shared,
  description:
    "Return `git status --short --branch` for an authorized Quixotic project workspace (L2 read access).",
  parameters: Schema.Struct({
    projectId: ProjectId,
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    output: Schema.String,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, onlyL2);

const WorkspaceGitDiffTool = Tool.make("workspace_git_diff", {
  ...shared,
  description:
    "Return bounded `git diff` output for an authorized Quixotic project workspace (L2 read access).",
  parameters: Schema.Struct({
    projectId: ProjectId,
    staged: Schema.optionalKey(
      Schema.Boolean.annotate({ description: "Inspect staged (`--cached`) diff." }),
    ),
    statOnly: Schema.optionalKey(
      Schema.Boolean.annotate({ description: "Return only `--stat` summary." }),
    ),
    path: Schema.optionalKey(
      Schema.String.annotate({ description: "Optional relative path inside the workspace." }),
    ),
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    truncated: Schema.Boolean,
    output: Schema.String,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, onlyL2);

const WorkspaceWriteFileTool = Tool.make("workspace_write_file", {
  ...shared,
  description:
    "Create or overwrite a text file inside an authorized Quixotic project workspace (L3 write access). Sensitive files are blocked.",
  parameters: Schema.Struct({
    projectId: ProjectId,
    path: Schema.String.annotate({
      description: "Relative path to create or overwrite inside the project workspace.",
    }),
    content: Schema.String.annotate({
      description: "Full UTF-8 file content to write (max 512 KB).",
    }),
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    path: Schema.String,
    bytesWritten: Schema.Number,
  }),
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, onlyL3);

const WorkspaceEditFileTool = Tool.make("workspace_edit_file", {
  ...shared,
  description:
    "Replace an exact text snippet inside an existing file in an authorized Quixotic project workspace (L3 write access).",
  parameters: Schema.Struct({
    projectId: ProjectId,
    path: Schema.String,
    target: Schema.String.annotate({
      description: "Exact existing text to replace.",
    }),
    replacement: Schema.String.annotate({
      description: "Replacement text.",
    }),
    replaceAll: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: "Replace all occurrences instead of requiring a unique match.",
      }),
    ),
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    path: Schema.String,
    replacements: Schema.Number,
  }),
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, onlyL3);

const WorkspaceRunCommandTool = Tool.make("workspace_run_command", {
  ...shared,
  description:
    "Run a guarded shell command inside an authorized Quixotic project workspace (L3 write/exec access). Sensitive host environment variables are stripped and output/timeout are bounded.",
  parameters: Schema.Struct({
    projectId: ProjectId,
    command: Schema.String.annotate({
      description: "Shell command to execute inside the workspace.",
    }),
    subdir: Schema.optionalKey(
      Schema.String.annotate({
        description: "Optional relative subdirectory inside the project workspace.",
      }),
    ),
    timeoutSeconds: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 120 })).annotate({
        description: "Command timeout in seconds (default 30, max 120).",
      }),
    ),
  }),
  success: Schema.Struct({
    projectId: ProjectId,
    cwd: Schema.String,
    exitCode: Schema.NullOr(Schema.Number),
    timedOut: Schema.Boolean,
    truncated: Schema.Boolean,
    stdout: Schema.String,
    stderr: Schema.String,
  }),
})
  .annotate(Tool.Readonly, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, onlyL3);

export const WorkspaceToolkit = Toolkit.make(
  WorkspaceListDirectoryTool,
  WorkspaceReadFileTool,
  WorkspaceSearchFilesTool,
  WorkspaceGitStatusTool,
  WorkspaceGitDiffTool,
  WorkspaceWriteFileTool,
  WorkspaceEditFileTool,
  WorkspaceRunCommandTool,
);
