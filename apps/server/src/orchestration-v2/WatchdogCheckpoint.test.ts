// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import {
  type OrchestrationV2ThreadShell,
  ProjectId,
  ThreadId,
  type VcsError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import { expect } from "vite-plus/test";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";
import {
  makeWatchdogCheckpoint,
  WATCHDOG_CHECKPOINT_REFS_PREFIX,
  watchdogCheckpointRefForThread,
} from "./WatchdogCheckpoint.ts";

const layerServerConfig = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-watchdog-checkpoint-test-",
});
const layerVcsProcessTest = VcsProcess.layer.pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerVcsDriverTest = VcsDriverRegistry.layer.pipe(Layer.provide(layerVcsProcessTest));
const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provideMerge(layerVcsDriverTest),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerBase = layerCheckpointStoreTest.pipe(
  Layer.provideMerge(layerVcsProcessTest),
  Layer.provideMerge(layerVcsDriverTest),
  Layer.provideMerge(layerServerConfig),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

function makeTmpDir(
  prefix = "watchdog-checkpoint-test-",
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* fileSystem.makeTempDirectoryScoped({ prefix });
  });
}

function writeTextFile(
  filePath: string,
  contents: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.writeFileString(filePath, contents);
  });
}

function git(
  cwd: string,
  args: ReadonlyArray<string>,
): Effect.Effect<string, VcsError, VcsProcess.VcsProcess> {
  return Effect.gen(function* () {
    const vcsProcess = yield* VcsProcess.VcsProcess;
    const result = yield* vcsProcess.run({
      operation: "WatchdogCheckpoint.test.git",
      command: "git",
      cwd,
      args,
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });
}

function initRepoWithCommit(
  cwd: string,
): Effect.Effect<
  void,
  VcsError | PlatformError.PlatformError,
  VcsProcess.VcsProcess | FileSystem.FileSystem
> {
  return Effect.gen(function* () {
    yield* git(cwd, ["init"]);
    yield* git(cwd, ["config", "user.email", "test@test.com"]);
    yield* git(cwd, ["config", "user.name", "Test"]);
    yield* writeTextFile(NodePath.join(cwd, "README.md"), "initial\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "initial commit"]);
  });
}

function makeThreadShell(input: {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly worktreePath: string | null;
}): OrchestrationV2ThreadShell {
  return {
    id: input.id,
    projectId: input.projectId,
    worktreePath: input.worktreePath,
  } as OrchestrationV2ThreadShell;
}

function stubProjectStore(
  workspaceRoots: ReadonlyMap<ProjectId, string>,
): Layer.Layer<ProjectStore.ProjectStoreV2> {
  return Layer.succeed(
    ProjectStore.ProjectStoreV2,
    ProjectStore.ProjectStoreV2.of({
      apply: () => Effect.void,
      get: (projectId) => {
        const workspaceRoot = workspaceRoots.get(projectId);
        return Effect.succeed(
          workspaceRoot === undefined
            ? Option.none()
            : Option.some({ projectId, workspaceRoot } as ProjectStore.ProjectRow),
        );
      },
      list: () => Effect.succeed([]),
      findActiveByWorkspaceRoot: () => Effect.succeedNone,
      getShell: () => Effect.succeedNone,
      listShells: () => Effect.succeed([]),
    }),
  );
}

function stubWorkspaceFolders(
  foldersByKey: (input: {
    readonly projectId: ProjectId;
    readonly worktreePath: string | null;
  }) => ReadonlyArray<WorkspaceFolders.ThreadFolder>,
): Layer.Layer<WorkspaceFolders.WorkspaceFolders> {
  return Layer.succeed(
    WorkspaceFolders.WorkspaceFolders,
    WorkspaceFolders.WorkspaceFolders.of({
      forThread: (input) =>
        Effect.succeed({
          folders: foldersByKey(input),
          extraRoots: [],
        }),
      submodules: () => Effect.succeed([]),
      list: () => Effect.succeed({ folders: [] }),
      scan: () =>
        Effect.succeed({
          workspaceRoot: "",
          isGitRepository: false,
          codeWorkspaceFile: null,
          folders: [],
        }),
    }),
  );
}

it.layer(layerBase)("makeWatchdogCheckpoint", (it) => {
  it.effect(
    "captures staged, unstaged, and untracked changes without altering HEAD, index, working tree, or remote",
    () =>
      Effect.gen(function* () {
        const repo = yield* makeTmpDir("watchdog-repo-");
        const bareRemote = yield* makeTmpDir("watchdog-remote-");
        yield* initRepoWithCommit(repo);
        yield* git(bareRemote, ["init", "--bare"]);
        yield* git(repo, ["remote", "add", "origin", bareRemote]);

        yield* writeTextFile(NodePath.join(repo, "staged.txt"), "staged content\n");
        yield* git(repo, ["add", "staged.txt"]);
        yield* writeTextFile(NodePath.join(repo, "README.md"), "unstaged edit\n");
        yield* writeTextFile(NodePath.join(repo, "untracked.txt"), "untracked content\n");

        const headBefore = yield* git(repo, ["rev-parse", "HEAD"]);
        const statusBefore = yield* git(repo, ["status", "--porcelain=v1"]);
        const cachedDiffBefore = yield* git(repo, ["diff", "--cached"]);
        const worktreeDiffBefore = yield* git(repo, ["diff"]);
        const remoteRefsBefore = yield* git(repo, ["ls-remote", "origin"]);

        const projectId = ProjectId.make("project-1");
        const threadId = ThreadId.make("thread-watchdog-1");
        const thread = makeThreadShell({ id: threadId, projectId, worktreePath: null });

        const capture = yield* makeWatchdogCheckpoint.pipe(
          Effect.provide(
            Layer.mergeAll(
              stubProjectStore(new Map([[projectId, repo]])),
              stubWorkspaceFolders(() => []),
            ),
          ),
        );

        yield* capture(thread);

        const ref = yield* watchdogCheckpointRefForThread(threadId);
        expect(ref.startsWith(`${WATCHDOG_CHECKPOINT_REFS_PREFIX}/`)).toBe(true);

        const refs = yield* git(repo, ["for-each-ref", "--format=%(refname)", "refs/t3/watchdog"]);
        expect(refs.split("\n").filter(Boolean)).toEqual([ref]);

        expect(yield* git(repo, ["show", `${ref}:staged.txt`])).toBe("staged content");
        expect(yield* git(repo, ["show", `${ref}:README.md`])).toBe("unstaged edit");
        expect(yield* git(repo, ["show", `${ref}:untracked.txt`])).toBe("untracked content");

        expect(yield* git(repo, ["rev-parse", "HEAD"])).toBe(headBefore);
        expect(yield* git(repo, ["status", "--porcelain=v1"])).toBe(statusBefore);
        expect(yield* git(repo, ["diff", "--cached"])).toBe(cachedDiffBefore);
        expect(yield* git(repo, ["diff"])).toBe(worktreeDiffBefore);
        expect(yield* git(repo, ["ls-remote", "origin"])).toBe(remoteRefsBefore);

        const fileSystem = yield* FileSystem.FileSystem;
        expect(yield* fileSystem.readFileString(NodePath.join(repo, "README.md"))).toBe(
          "unstaged edit\n",
        );
        expect(yield* fileSystem.readFileString(NodePath.join(repo, "untracked.txt"))).toBe(
          "untracked content\n",
        );
      }),
  );

  it.effect(
    "overwrites the same stable ref per thread on repeated captures without accumulating refs",
    () =>
      Effect.gen(function* () {
        const repo = yield* makeTmpDir("watchdog-overwrite-");
        yield* initRepoWithCommit(repo);

        const projectId = ProjectId.make("project-overwrite");
        const threadA = makeThreadShell({
          id: ThreadId.make("thread-a"),
          projectId,
          worktreePath: null,
        });
        const threadB = makeThreadShell({
          id: ThreadId.make("thread-b"),
          projectId,
          worktreePath: null,
        });

        const capture = yield* makeWatchdogCheckpoint.pipe(
          Effect.provide(
            Layer.mergeAll(
              stubProjectStore(new Map([[projectId, repo]])),
              stubWorkspaceFolders(() => []),
            ),
          ),
        );

        const refA = yield* watchdogCheckpointRefForThread(threadA.id);
        const refB = yield* watchdogCheckpointRefForThread(threadB.id);
        expect(refA).not.toBe(refB);

        yield* writeTextFile(NodePath.join(repo, "note.txt"), "v1\n");
        yield* capture(threadA);
        const sha1 = yield* git(repo, ["rev-parse", refA]);
        expect(yield* git(repo, ["show", `${refA}:note.txt`])).toBe("v1");

        yield* writeTextFile(NodePath.join(repo, "note.txt"), "v2\n");
        yield* capture(threadA);
        const sha2 = yield* git(repo, ["rev-parse", refA]);
        expect(sha2).not.toBe(sha1);
        expect(yield* git(repo, ["show", `${refA}:note.txt`])).toBe("v2");

        const refsAfterA = yield* git(repo, [
          "for-each-ref",
          "--format=%(refname)",
          "refs/t3/watchdog",
        ]);
        expect(refsAfterA.split("\n").filter(Boolean)).toEqual([refA]);

        yield* capture(threadB);
        const refsAfterB = (yield* git(repo, [
          "for-each-ref",
          "--format=%(refname)",
          "refs/t3/watchdog",
        ]))
          .split("\n")
          .filter(Boolean)
          .toSorted();
        expect(refsAfterB).toEqual([refA, refB].toSorted());
      }),
  );

  it.effect(
    "captures cwd and WorkspaceFolders.forThread Git folders, uses worktreePath when set, and ignores non-Git folders",
    () =>
      Effect.gen(function* () {
        const plainCwd = yield* makeTmpDir("watchdog-plain-cwd-");
        const worktreeRepo = yield* makeTmpDir("watchdog-worktree-");
        const trackedGitRepo = yield* makeTmpDir("watchdog-tracked-git-");
        const trackedPlainDir = yield* makeTmpDir("watchdog-tracked-plain-");
        yield* initRepoWithCommit(worktreeRepo);
        yield* initRepoWithCommit(trackedGitRepo);

        yield* writeTextFile(NodePath.join(worktreeRepo, "wt.txt"), "worktree change\n");
        yield* writeTextFile(NodePath.join(trackedGitRepo, "tracked.txt"), "tracked change\n");
        yield* writeTextFile(NodePath.join(trackedPlainDir, "plain.txt"), "plain file\n");

        const projectId = ProjectId.make("project-multi");
        const threadPlainCwd = makeThreadShell({
          id: ThreadId.make("thread-plain-cwd"),
          projectId,
          worktreePath: null,
        });
        const threadWorktree = makeThreadShell({
          id: ThreadId.make("thread-worktree"),
          projectId,
          worktreePath: worktreeRepo,
        });

        const capture = yield* makeWatchdogCheckpoint.pipe(
          Effect.provide(
            Layer.mergeAll(
              stubProjectStore(new Map([[projectId, plainCwd]])),
              stubWorkspaceFolders((input) =>
                input.worktreePath === null
                  ? [
                      { name: "tracked-git", path: trackedGitRepo, isGitRepository: true },
                      { name: "tracked-plain", path: trackedPlainDir, isGitRepository: false },
                    ]
                  : [
                      // Duplicate of cwd should be deduplicated cleanly.
                      { name: "wt-dup", path: worktreeRepo, isGitRepository: true },
                      { name: "tracked-git", path: trackedGitRepo, isGitRepository: true },
                      { name: "tracked-plain", path: trackedPlainDir, isGitRepository: false },
                    ],
              ),
            ),
          ),
        );

        // Non-Git cwd is ignored; tracked Git repo is captured; non-Git tracked folder is ignored.
        yield* capture(threadPlainCwd);
        const refPlain = yield* watchdogCheckpointRefForThread(threadPlainCwd.id);
        expect(yield* git(trackedGitRepo, ["show", `${refPlain}:tracked.txt`])).toBe(
          "tracked change",
        );

        // Worktree cwd and tracked Git repo are both captured.
        yield* capture(threadWorktree);
        const refWorktree = yield* watchdogCheckpointRefForThread(threadWorktree.id);
        expect(yield* git(worktreeRepo, ["show", `${refWorktree}:wt.txt`])).toBe("worktree change");
        expect(yield* git(trackedGitRepo, ["show", `${refWorktree}:tracked.txt`])).toBe(
          "tracked change",
        );
      }),
  );

  it.effect("propagates Git failures instead of swallowing them", () =>
    Effect.gen(function* () {
      const brokenRepo = yield* makeTmpDir("watchdog-broken-");
      yield* git(brokenRepo, ["init"]);
      yield* writeTextFile(NodePath.join(brokenRepo, ".git", "config"), "invalid config\n");

      const projectId = ProjectId.make("project-broken");
      const thread = makeThreadShell({
        id: ThreadId.make("thread-broken"),
        projectId,
        worktreePath: null,
      });

      const capture = yield* makeWatchdogCheckpoint.pipe(
        Effect.provide(
          Layer.mergeAll(
            stubProjectStore(new Map([[projectId, brokenRepo]])),
            stubWorkspaceFolders(() => []),
          ),
        ),
      );

      const error = yield* Effect.flip(capture(thread));
      expect(error._tag).toBe("VcsProcessExitError");
    }),
  );
});
