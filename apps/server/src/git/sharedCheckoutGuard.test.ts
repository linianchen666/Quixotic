import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId, type ProjectTrackedFolder } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import { assertCheckoutIdle, busyThreadsInCheckout } from "./sharedCheckoutGuard.ts";

const projectId = ProjectId.make("project-a");
const otherProjectId = ProjectId.make("project-b");
const nestedProjectId = ProjectId.make("project-nested");
const childRepositoryProjectId = ProjectId.make("project-child-repository");
const trackedProjectId = ProjectId.make("project-tracked");

const thread = (
  title: string,
  overrides: {
    readonly projectId?: ProjectId;
    readonly worktreePath?: string | null;
    readonly activityRunStatus?: "preparing" | "starting" | "running" | "waiting" | null;
    readonly archived?: boolean;
  } = {},
) => ({
  archived: overrides.archived ?? false,
  id: ThreadId.make(title),
  title,
  projectId: overrides.projectId ?? projectId,
  worktreePath: overrides.worktreePath ?? null,
  activityRunStatus:
    overrides.activityRunStatus === undefined ? "running" : overrides.activityRunStatus,
});

describe("busyThreadsInCheckout", () => {
  it("finds running local threads in the project root checkout", () => {
    const busy = busyThreadsInCheckout({
      checkoutPaths: ["/repo"],
      projectIds: new Set([projectId]),
      threads: [
        thread("local running"),
        thread("local idle", { activityRunStatus: null }),
        thread("worktree running", { worktreePath: "/worktrees/a" }),
        thread("other project", { projectId: otherProjectId }),
      ],
    });

    expect(busy.map(({ title }) => title)).toEqual(["local running"]);
  });

  it("finds running threads that share a worktree", () => {
    const busy = busyThreadsInCheckout({
      checkoutPaths: ["/worktrees/a"],
      projectIds: new Set(),
      threads: [
        thread("same worktree", { worktreePath: "/worktrees/a", activityRunStatus: "waiting" }),
        thread("other worktree", { worktreePath: "/worktrees/b" }),
        thread("local running"),
      ],
    });

    expect(busy.map(({ title }) => title)).toEqual(["same worktree"]);
  });
});

describe("assertCheckoutIdle", () => {
  const guardLayer = (input: {
    readonly repositoryRoot: string | null | ((cwd: string) => string | null);
    readonly threads: ReadonlyArray<ReturnType<typeof thread>>;
    readonly projects?: ReadonlyArray<{
      readonly id: ProjectId;
      readonly workspaceRoot: string;
      readonly trackedFolders?: ReadonlyArray<ProjectTrackedFolder>;
    }>;
    readonly taskFolderFor?: (cwd: string) => { readonly projectPath: string } | null;
    readonly failSnapshot?: boolean;
  }) =>
    Layer.mergeAll(
      Layer.mock(GitWorkflowService.GitWorkflowService)({
        repositoryRoot: (cwd) =>
          Effect.succeed(
            typeof input.repositoryRoot === "function"
              ? input.repositoryRoot(cwd)
              : cwd.startsWith("/repo/child")
                ? "/repo/child"
                : input.repositoryRoot,
          ),
      }),
      Layer.mock(ProjectService.ProjectService)({
        snapshot: Effect.succeed({
          projects: input.projects ?? [
            { id: projectId, workspaceRoot: "/repo" },
            { id: nestedProjectId, workspaceRoot: "/repo/packages/app" },
            { id: childRepositoryProjectId, workspaceRoot: "/repo/child" },
            { id: otherProjectId, workspaceRoot: "/other" },
          ],
        } as never),
      }),
      Layer.mock(TaskFolders.TaskFolders)({
        find: (cwd) => Effect.succeed((input.taskFolderFor?.(cwd) ?? null) as never),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getShellSnapshot: () =>
          input.failSnapshot
            ? Effect.fail("snapshot lookup failed" as never)
            : Effect.succeed({
                threads: input.threads.filter((candidate) => !candidate.archived),
                archivedThreads: input.threads.filter((candidate) => candidate.archived),
              } as never),
      }),
    );

  it.effect("refuses a switch from a subdirectory of a busy checkout", () =>
    Effect.gen(function* () {
      const error = yield* assertCheckoutIdle("test", "/repo/src").pipe(
        Effect.flip,
        Effect.provide(guardLayer({ repositoryRoot: "/repo", threads: [thread("local running")] })),
      );
      expect(error.detail).toContain("'local running'");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails open when the thread snapshot lookup fails", () =>
    assertCheckoutIdle("test", "/repo").pipe(
      Effect.provide(
        Layer.merge(
          NodeServices.layer,
          guardLayer({
            repositoryRoot: "/repo",
            threads: [thread("local running")],
            failSnapshot: true,
          }),
        ),
      ),
    ),
  );

  it.effect("refuses a switch while a nested project or archived thread is working", () =>
    Effect.gen(function* () {
      const error = yield* assertCheckoutIdle("test", "/repo").pipe(
        Effect.flip,
        Effect.provide(
          guardLayer({
            repositoryRoot: "/repo",
            threads: [
              thread("nested running", { projectId: nestedProjectId }),
              thread("archived running", { archived: true }),
              thread("other running", { projectId: otherProjectId }),
              thread("child repository running", { projectId: childRepositoryProjectId }),
            ],
          }),
        ),
      );
      // Exactly these two: a third busy thread would read "and 1 more".
      expect(error.detail).toMatch(
        /^'(nested|archived) running' and '(nested|archived) running' are still working/,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a switch while a thread works in a subfolder or symlink of the checkout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-shared-guard-sub-" });
      const repo = path.join(root, "repo");
      const repoSub = path.join(repo, "apps", "web");
      const nestedRepo = path.join(repo, "child");
      const otherRepo = path.join(root, "other");
      const aliasSub = path.join(root, "alias-sub");
      for (const dir of [repoSub, path.join(nestedRepo, ".git"), path.join(otherRepo, ".git")]) {
        yield* fs.makeDirectory(dir, { recursive: true });
      }
      yield* fs.symlink(repoSub, aliasSub);

      const check = (worktreePath: string, archived = false) =>
        assertCheckoutIdle("GitWorkflowService.switchRef", repo).pipe(
          Effect.match({ onFailure: (error) => error.detail, onSuccess: () => "allowed" }),
          Effect.provide(
            guardLayer({
              repositoryRoot: (cwd) =>
                cwd === nestedRepo || cwd === otherRepo
                  ? cwd
                  : cwd === repo || cwd === repoSub
                    ? repo
                    : null,
              threads: [thread("running", { worktreePath, archived })],
            }),
          ),
        );

      expect(yield* check(repoSub)).toContain("'running' is still working");
      expect(yield* check(aliasSub)).toContain("'running' is still working");
      expect(yield* check(aliasSub, true)).toContain("'running' is still working");
      expect(yield* check(nestedRepo)).toBe("allowed");
      expect(yield* check(otherRepo)).toBe("allowed");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "refuses a switch for extra tracked project folders, freshly discovered child repos, and task folders",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-shared-guard-folders-" });
        const workspace = path.join(root, "workspace");
        const discoveredRepo = path.join(workspace, "discovered-repo");
        const extraRepo = path.join(root, "extra-repo");
        const extraSub = path.join(extraRepo, "packages", "core");
        const extraAlias = path.join(root, "extra-alias");
        const taskProject = path.join(root, "task", "project");
        const taskRepo = path.join(root, "task", "repo");
        for (const dir of [
          path.join(discoveredRepo, ".git"),
          extraSub,
          path.join(extraRepo, ".git"),
          taskProject,
          path.join(taskRepo, ".git"),
        ]) {
          yield* fs.makeDirectory(dir, { recursive: true });
        }
        yield* fs.symlink(extraRepo, extraAlias);

        // Tracked extra directory (including switching through a symlink or subdirectory).
        const trackedError = yield* assertCheckoutIdle(
          "GitWorkflowService.switchRef",
          extraAlias,
        ).pipe(
          Effect.flip,
          Effect.provide(
            guardLayer({
              repositoryRoot: (cwd) => (cwd === extraAlias || cwd === extraRepo ? extraRepo : null),
              projects: [
                {
                  id: trackedProjectId,
                  workspaceRoot: workspace,
                  trackedFolders: [{ path: extraRepo, name: "extra" }],
                },
              ],
              threads: [thread("tracked thread", { projectId: trackedProjectId })],
            }),
          ),
        );
        expect(trackedError.detail).toContain("'tracked thread' is still working");

        // Tracked subdirectory inside the checkout shares the checkout root.
        const trackedSubError = yield* assertCheckoutIdle(
          "GitWorkflowService.switchRef",
          extraRepo,
        ).pipe(
          Effect.flip,
          Effect.provide(
            guardLayer({
              repositoryRoot: (cwd) => (cwd === extraRepo || cwd === extraSub ? extraRepo : null),
              projects: [
                {
                  id: trackedProjectId,
                  workspaceRoot: workspace,
                  trackedFolders: [{ path: extraSub, name: "core" }],
                },
              ],
              threads: [thread("tracked sub thread", { projectId: trackedProjectId })],
            }),
          ),
        );
        expect(trackedSubError.detail).toContain("'tracked sub thread' is still working");

        // Freshly cloned child repository inside a project root before snapshot trackedFolders sync.
        const discoveredError = yield* assertCheckoutIdle(
          "GitWorkflowService.switchRef",
          discoveredRepo,
        ).pipe(
          Effect.flip,
          Effect.provide(
            guardLayer({
              repositoryRoot: (cwd) => (cwd === discoveredRepo ? discoveredRepo : null),
              projects: [{ id: trackedProjectId, workspaceRoot: workspace, trackedFolders: [] }],
              threads: [thread("workspace thread", { projectId: trackedProjectId })],
            }),
          ),
        );
        expect(discoveredError.detail).toContain("'workspace thread' is still working");

        // Task folder checkout maps back to the thread's recorded task project path.
        const taskError = yield* assertCheckoutIdle("GitWorkflowService.switchRef", taskRepo).pipe(
          Effect.flip,
          Effect.provide(
            guardLayer({
              repositoryRoot: (cwd) => (cwd === taskRepo ? taskRepo : null),
              taskFolderFor: (cwd) => (cwd === taskRepo ? { projectPath: taskProject } : null),
              threads: [thread("task thread", { worktreePath: taskProject })],
            }),
          ),
        );
        expect(taskError.detail).toContain("'task thread' is still working");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("allows a switch when no thread is working", () =>
    assertCheckoutIdle("test", "/repo").pipe(
      Effect.provide(
        Layer.merge(
          NodeServices.layer,
          guardLayer({
            repositoryRoot: "/repo",
            threads: [thread("local idle", { activityRunStatus: null })],
          }),
        ),
      ),
    ),
  );
});
