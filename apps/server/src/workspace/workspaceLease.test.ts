import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  withCheckpointRestoreReservation,
  withGitCheckoutLease,
  withTurnStartLease,
  withTurnStartLeases,
  withTurnStartReservation,
  withWorkspaceLease,
} from "./workspaceLease.ts";

describe("workspaceLease", () => {
  it.effect("canonicalizes symlinked, missing, and dangling paths to one workspace lease", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lease-canon-" });
      const realDir = path.join(root, "real");
      const repoDir = path.join(realDir, "repo");
      const missingDir = path.join(realDir, "missing");
      const linkDir = path.join(root, "link");
      const danglingLink = path.join(root, "dangling");
      yield* fs.makeDirectory(repoDir, { recursive: true });
      yield* fs.symlink(realDir, linkDir);
      yield* fs.symlink(missingDir, danglingLink);

      // Existing symlink alias and traversal through a nonexistent component share the same key.
      const firstEntered = yield* Deferred.make<void>();
      const releaseFirst = yield* Deferred.make<void>();
      let aliasEntered = false;
      let traversalEntered = false;
      const first = yield* withWorkspaceLease(
        repoDir,
        Deferred.succeed(firstEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseFirst)),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(firstEntered);

      const alias = yield* withWorkspaceLease(
        path.join(linkDir, "repo"),
        Effect.sync(() => {
          aliasEntered = true;
        }),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      const traversal = yield* withWorkspaceLease(
        path.join(linkDir, "absent", "..", "repo"),
        Effect.sync(() => {
          traversalEntered = true;
        }),
      ).pipe(Effect.forkChild({ startImmediately: true }));

      expect(aliasEntered).toBe(false);
      expect(traversalEntered).toBe(false);
      yield* Deferred.succeed(releaseFirst, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(alias);
      yield* Fiber.join(traversal);
      expect(aliasEntered).toBe(true);
      expect(traversalEntered).toBe(true);

      // Missing paths under a symlinked parent and a dangling symlink share one key.
      const missingEntered = yield* Deferred.make<void>();
      const releaseMissing = yield* Deferred.make<void>();
      let linkMissingEntered = false;
      let danglingEntered = false;
      const holdMissing = yield* withWorkspaceLease(
        missingDir,
        Deferred.succeed(missingEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseMissing)),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(missingEntered);

      const viaLink = yield* withWorkspaceLease(
        path.join(linkDir, "missing"),
        Effect.sync(() => {
          linkMissingEntered = true;
        }),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      const viaDangling = yield* withWorkspaceLease(
        danglingLink,
        Effect.sync(() => {
          danglingEntered = true;
        }),
      ).pipe(Effect.forkChild({ startImmediately: true }));

      expect(linkMissingEntered).toBe(false);
      expect(danglingEntered).toBe(false);
      yield* Deferred.succeed(releaseMissing, undefined);
      yield* Fiber.join(holdMissing);
      yield* Fiber.join(viaLink);
      yield* Fiber.join(viaDangling);
      expect(linkMissingEntered).toBe(true);
      expect(danglingEntered).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "serializes turn startup against checkout switches while keeping shared turn startups concurrent",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lease-shared-" });
        const repo = path.join(root, "repo");
        const alias = path.join(root, "alias");
        yield* fs.makeDirectory(repo, { recursive: true });
        yield* fs.symlink(repo, alias);

        const firstEntered = yield* Deferred.make<void>();
        const secondEntered = yield* Deferred.make<void>();
        const releaseFirst = yield* Deferred.make<void>();
        const releaseSecond = yield* Deferred.make<void>();

        const first = yield* withTurnStartLease(
          repo,
          Deferred.succeed(firstEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseFirst)),
          ),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        const second = yield* withTurnStartLease(
          alias,
          Deferred.succeed(secondEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseSecond)),
          ),
        ).pipe(Effect.forkChild({ startImmediately: true }));

        // Both shared turn startups enter concurrently without blocking each other.
        yield* Deferred.await(firstEntered);
        yield* Deferred.await(secondEntered);

        const checkoutEntered = yield* Deferred.make<void>();
        const releaseCheckout = yield* Deferred.make<void>();
        let checkoutStarted = false;
        const checkout = yield* withGitCheckoutLease(
          alias,
          Effect.sync(() => {
            checkoutStarted = true;
          }).pipe(
            Effect.andThen(Deferred.succeed(checkoutEntered, undefined)),
            Effect.andThen(Deferred.await(releaseCheckout)),
          ),
        ).pipe(Effect.forkChild({ startImmediately: true }));

        expect(checkoutStarted).toBe(false);
        yield* Deferred.succeed(releaseFirst, undefined);
        yield* Fiber.join(first);
        expect(checkoutStarted).toBe(false);

        yield* Deferred.succeed(releaseSecond, undefined);
        yield* Fiber.join(second);
        yield* Deferred.await(checkoutEntered);
        expect(checkoutStarted).toBe(true);

        // A later turn startup waits until the checkout switch releases its lease.
        let thirdStarted = false;
        const third = yield* withTurnStartLease(
          repo,
          Effect.sync(() => {
            thirdStarted = true;
          }),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        expect(thirdStarted).toBe(false);

        yield* Deferred.succeed(releaseCheckout, undefined);
        yield* Fiber.join(checkout);
        yield* Fiber.join(third);
        expect(thirdStarted).toBe(true);

        // Exclusive workspace leases wait out and block both turn startups and checkout switches.
        const wsEntered = yield* Deferred.make<void>();
        const releaseWs = yield* Deferred.make<void>();
        let turnAfterWs = false;
        let checkoutAfterWs = false;
        const wsHolder = yield* withWorkspaceLease(
          repo,
          Deferred.succeed(wsEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseWs))),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(wsEntered);

        const blockedTurn = yield* withTurnStartLease(
          alias,
          Effect.sync(() => {
            turnAfterWs = true;
          }),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        const blockedCheckout = yield* withGitCheckoutLease(
          alias,
          Effect.sync(() => {
            checkoutAfterWs = true;
          }),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        expect(turnAfterWs).toBe(false);
        expect(checkoutAfterWs).toBe(false);

        yield* Deferred.succeed(releaseWs, undefined);
        yield* Fiber.join(wsHolder);
        yield* Fiber.join(blockedTurn);
        yield* Fiber.join(blockedCheckout);
        expect(turnAfterWs).toBe(true);
        expect(checkoutAfterWs).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("sorts and deduplicates multi-root turn start leases without deadlocking", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lease-multi-" });
      const repoA = path.join(root, "repo-a");
      const repoB = path.join(root, "repo-b");
      const aliasA = path.join(root, "alias-a");
      yield* fs.makeDirectory(repoA, { recursive: true });
      yield* fs.makeDirectory(repoB, { recursive: true });
      yield* fs.symlink(repoA, aliasA);

      // Duplicate canonical keys do not deadlock against themselves.
      const deduped = yield* withTurnStartLeases([repoA, aliasA], Effect.succeed("ok"));
      expect(deduped).toBe("ok");

      // Opposite root orderings overlap concurrently and wait cleanly on a checkout lease.
      const checkoutEntered = yield* Deferred.make<void>();
      const releaseCheckout = yield* Deferred.make<void>();
      const holdB = yield* withGitCheckoutLease(
        repoB,
        Deferred.succeed(checkoutEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseCheckout)),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(checkoutEntered);

      const abEntered = yield* Deferred.make<void>();
      const baEntered = yield* Deferred.make<void>();
      const releaseBoth = yield* Deferred.make<void>();
      const ab = yield* withTurnStartLeases(
        [aliasA, repoB],
        Deferred.succeed(abEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseBoth))),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      const ba = yield* withTurnStartLeases(
        [repoB, repoA],
        Deferred.succeed(baEntered, undefined).pipe(Effect.andThen(Deferred.await(releaseBoth))),
      ).pipe(Effect.forkChild({ startImmediately: true }));

      expect(yield* Deferred.isDone(abEntered)).toBe(false);
      expect(yield* Deferred.isDone(baEntered)).toBe(false);

      yield* Deferred.succeed(releaseCheckout, undefined);
      yield* Fiber.join(holdB);
      yield* Deferred.await(abEntered);
      yield* Deferred.await(baEntered);
      yield* Deferred.succeed(releaseBoth, undefined);
      yield* Fiber.join(ab);
      yield* Fiber.join(ba);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves checkpoint restore reservation exclusion across overlapping paths", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-lease-reserve-" });
      const repo = path.join(root, "repo");
      const child = path.join(repo, "packages", "app");
      const alias = path.join(root, "alias");
      yield* fs.makeDirectory(child, { recursive: true });
      yield* fs.symlink(repo, alias);

      const restoreEntered = yield* Deferred.make<void>();
      const releaseRestore = yield* Deferred.make<void>();
      const restore = yield* withCheckpointRestoreReservation(
        fs,
        path,
        alias,
        Deferred.succeed(restoreEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseRestore)),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(restoreEntered);

      const turnAEntered = yield* Deferred.make<void>();
      const turnBEntered = yield* Deferred.make<void>();
      const releaseTurns = yield* Deferred.make<void>();
      const turnA = yield* withTurnStartReservation(
        fs,
        path,
        child,
        Deferred.succeed(turnAEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseTurns)),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      const turnB = yield* withTurnStartReservation(
        fs,
        path,
        repo,
        Deferred.succeed(turnBEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseTurns)),
        ),
      ).pipe(Effect.forkChild({ startImmediately: true }));

      expect(yield* Deferred.isDone(turnAEntered)).toBe(false);
      expect(yield* Deferred.isDone(turnBEntered)).toBe(false);

      yield* Deferred.succeed(releaseRestore, undefined);
      yield* Fiber.join(restore);
      yield* Deferred.await(turnAEntered);
      yield* Deferred.await(turnBEntered);
      yield* Deferred.succeed(releaseTurns, undefined);
      yield* Fiber.join(turnA);
      yield* Fiber.join(turnB);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
