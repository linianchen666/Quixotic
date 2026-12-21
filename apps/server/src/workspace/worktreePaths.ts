import type { ThreadId } from "@t3tools/contracts";
import {
  isNetworkPath,
  isWindowsAbsolutePath,
  normalizeProjectPathForComparison,
} from "@t3tools/shared/path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/** Whether `target` is `root` or a path inside it, under {@link normalizeProjectPathForComparison}. */
export function isSameOrInsideProjectPath(root: string, target: string): boolean {
  const rootKey = normalizeProjectPathForComparison(root);
  const targetKey = normalizeProjectPathForComparison(target);
  if (targetKey === rootKey) return true;
  const separator = isWindowsAbsolutePath(rootKey) ? "\\" : "/";
  return targetKey.startsWith(rootKey.endsWith(separator) ? rootKey : `${rootKey}${separator}`);
}

// Resolve the nearest existing ancestor when a path does not exist yet, so missing subdirectories
// under a symlinked worktree still canonicalize onto the same root without touching non-absolute
// foreign paths.
const canonicalizeRealPath = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string> =>
  fileSystem.realPath(target).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => {
      if (!path.isAbsolute(target)) return Effect.succeed(target);
      const parent = path.dirname(target);
      return parent === target
        ? Effect.succeed(target)
        : canonicalizeRealPath(fileSystem, path, parent).pipe(
            Effect.map((resolved) => path.join(resolved, path.basename(target))),
          );
    }),
    Effect.orElseSucceed(() => target),
  );

// Touching a network or WSL path from Windows can authenticate or cross 9P, so keep it as written.
const resolveWorktreeRealPath = Effect.fnUntraced(function* (target: string) {
  if (isNetworkPath(target.trim())) return target;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* canonicalizeRealPath(fileSystem, path, target);
});

/** Both the path as written and its symlink-resolved form, deduplicated when they match. */
export const worktreePathVariants = Effect.fnUntraced(function* (value: string) {
  const real = yield* resolveWorktreeRealPath(value);
  return real === value ? [value] : [value, real];
});

/**
 * The bindings whose path is `worktreePath` or inside it, as written or once both sides are
 * resolved: a thread can store the worktree through a symbolic link.
 */
export const findWorktreeThreadIds = Effect.fn("TaskFolders.findWorktreeThreadIds")(function* (
  bindings: ReadonlyArray<{ readonly threadId: ThreadId; readonly worktreePath: string }>,
  worktreePath: string,
) {
  const worktreeRealPath = yield* resolveWorktreeRealPath(worktreePath);
  const storedPaths = [...new Set(bindings.map((binding) => binding.worktreePath))];
  const realPaths = new Map(
    yield* Effect.forEach(storedPaths, (storedPath) =>
      resolveWorktreeRealPath(storedPath).pipe(Effect.map((real) => [storedPath, real] as const)),
    ),
  );
  return bindings
    .filter(
      (binding) =>
        isSameOrInsideProjectPath(worktreePath, binding.worktreePath) ||
        isSameOrInsideProjectPath(
          worktreeRealPath,
          realPaths.get(binding.worktreePath) ?? binding.worktreePath,
        ),
    )
    .map((binding) => binding.threadId);
});
