import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  findWorktreeThreadIds,
  isSameOrInsideProjectPath,
  worktreePathVariants,
} from "./worktreePaths.ts";

it.effect("matches equal and nested project paths across POSIX, Windows, and WSL spellings", () =>
  Effect.sync(() => {
    assert.isTrue(isSameOrInsideProjectPath("/repo/wt", "/repo/wt"));
    assert.isTrue(isSameOrInsideProjectPath("/repo/wt/", "/repo/wt/sub/dir"));
    assert.isFalse(isSameOrInsideProjectPath("/repo/wt", "/repo/wt2"));
    assert.isTrue(isSameOrInsideProjectPath("/", "/repo/wt"));

    assert.isTrue(isSameOrInsideProjectPath("C:\\Work\\wt", "c:/work/wt"));
    assert.isTrue(isSameOrInsideProjectPath("C:/Work/wt/", "c:\\work\\wt\\nested"));
    assert.isFalse(isSameOrInsideProjectPath("C:\\Work\\wt", "C:\\Work\\wt-other"));
    assert.isTrue(isSameOrInsideProjectPath("C:\\", "c:/work/wt"));

    assert.isTrue(
      isSameOrInsideProjectPath(
        "\\\\wsl.localhost\\Ubuntu\\home\\wt",
        "\\\\WSL.LOCALHOST\\ubuntu\\home\\wt\\sub",
      ),
    );
    assert.isFalse(
      isSameOrInsideProjectPath(
        "\\\\wsl.localhost\\Ubuntu\\home\\wt",
        "\\\\wsl.localhost\\Ubuntu\\home\\wt2",
      ),
    );
  }),
);

it.live(
  "finds threads using a worktree directly, in subdirectories, or through symlink aliases",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmp = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-worktree-paths-" }),
      );
      const worktree = path.join(tmp, "feature");
      const sub = path.join(worktree, "apps", "web");
      const sibling = path.join(tmp, "feature-2");
      const alias = path.join(tmp, "feature-alias");
      yield* fileSystem.makeDirectory(sub, { recursive: true });
      yield* fileSystem.makeDirectory(sibling, { recursive: true });
      yield* fileSystem.symlink(worktree, alias);

      const directId = ThreadId.make("thread:direct");
      const subId = ThreadId.make("thread:sub");
      const aliasId = ThreadId.make("thread:alias");
      const aliasMissingSubId = ThreadId.make("thread:alias-missing-sub");
      const siblingId = ThreadId.make("thread:sibling");
      const bindings = [
        { threadId: directId, worktreePath: worktree },
        { threadId: subId, worktreePath: sub },
        { threadId: aliasId, worktreePath: alias },
        { threadId: aliasMissingSubId, worktreePath: path.join(alias, "not-yet-created") },
        { threadId: siblingId, worktreePath: sibling },
      ];

      assert.deepEqual(yield* findWorktreeThreadIds(bindings, worktree), [
        directId,
        subId,
        aliasId,
        aliasMissingSubId,
      ]);
      assert.deepEqual(yield* findWorktreeThreadIds(bindings, alias), [
        directId,
        subId,
        aliasId,
        aliasMissingSubId,
      ]);
      assert.deepEqual(yield* worktreePathVariants(alias), [alias, worktree]);
      assert.deepEqual(yield* worktreePathVariants(worktree), [worktree]);
      assert.deepEqual(yield* worktreePathVariants("\\\\wsl.localhost\\Ubuntu\\wt"), [
        "\\\\wsl.localhost\\Ubuntu\\wt",
      ]);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
