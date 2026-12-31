import { CheckpointRef, type OrchestrationV2ThreadShell, type ThreadId } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";

import * as Path from "effect/Path";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";

import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";

export const WATCHDOG_CHECKPOINT_REFS_PREFIX = "refs/t3/watchdog";

export const watchdogCheckpointRefForThread = Effect.fn("WatchdogCheckpoint.refForThread")(
  function* (threadId: ThreadId) {
    const crypto = yield* Digest.Digest;
    const digest = yield* crypto
      .digest(Digest.sha256, new TextEncoder().encode(threadId))
      .pipe(Effect.orDie);
    return CheckpointRef.make(
      `${WATCHDOG_CHECKPOINT_REFS_PREFIX}/${Hex.encode(digest).slice(0, 32)}`,
    );
  },
);

const excludePathsFor = (
  path: Path.Path,
  target: string,
  allDirs: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const inside: Array<string> = [];
  for (const other of allDirs) {
    if (other === target) continue;
    const relative = path.relative(target, other);
    if (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    ) {
      inside.push(relative.split(path.sep).join("/"));
    }
  }
  return inside;
};

// Reuse one private ref per thread and repository, even after many failed retries.
export const makeWatchdogCheckpoint = Effect.gen(function* () {
  const projectStore = yield* ProjectStore.ProjectStoreV2;
  const workspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
  const checkpointStore = yield* CheckpointStore.CheckpointStore;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;

  const refForThread = (threadId: ThreadId) =>
    watchdogCheckpointRefForThread(threadId).pipe(Effect.provideService(Digest.Digest, digest));

  return Effect.fn("WatchdogCheckpoint.capture")(function* (thread: OrchestrationV2ThreadShell) {
    let cwd = thread.worktreePath;
    if (cwd === null) {
      const project = yield* projectStore.get(thread.projectId);
      if (project._tag === "None") {
        return yield* new ProjectStore.ProjectStoreV2Error({
          operation: "watchdog.checkpoint",
          cause: "Project is no longer available.",
        });
      }
      cwd = project.value.workspaceRoot;
    }
    const { folders } = yield* workspaceFolders.forThread(thread);
    const candidates = Array.from(
      new Set([
        path.resolve(cwd),
        ...folders
          .filter((folder) => folder.isGitRepository)
          .map((folder) => path.resolve(folder.path)),
      ]),
    );
    const checkpointRef = yield* refForThread(thread.id);

    yield* Effect.forEach(
      candidates,
      Effect.fnUntraced(function* (dir) {
        if (!(yield* checkpointStore.isGitRepository(dir))) return;
        const excludePaths = excludePathsFor(path, dir, candidates);
        yield* checkpointStore.captureCheckpoint({
          cwd: dir,
          checkpointRef,
          ...(excludePaths.length > 0 ? { excludePaths } : {}),
        });
      }),
      { discard: true },
    );
  });
});
