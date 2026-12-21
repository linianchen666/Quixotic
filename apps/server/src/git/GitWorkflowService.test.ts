import { assert, expect, it } from "@effect/vitest";
import { GitCommandError } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { withTurnStartLease } from "../workspace/workspaceLease.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              resolve: () => Effect.succeed({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
            }),
          ),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-ref-named-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("reads no HEAD path from a removed worktree without spawning Git", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const parent = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-removed-wt-" });
      const removed = `${parent}/removed`;
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      assert.strictEqual(yield* workflow.headPath(removed), null);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({})),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provide(
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              execute: (input) => Effect.die(`spawned Git in ${input.cwd}`),
            }),
          ),
        ),
      ),
    ),
  );

  it.effect(
    "runs beforeCheckout inside the checkout lease for switchRef, createRef(switchRef), and local preparePullRequestThread",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkout-lease-" });
        const repo = path.join(root, "repo");
        const alias = path.join(root, "alias");
        yield* fileSystem.makeDirectory(repo, { recursive: true });
        yield* fileSystem.symlink(repo, alias);

        const executed: Array<string> = [];
        const workflowLayer = GitWorkflowService.layer.pipe(
          Layer.provide(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              resolve: ({ cwd }) =>
                Effect.succeed({
                  kind: "git",
                  repository: { rootPath: cwd },
                } as VcsDriverRegistry.VcsDriverHandle),
            }),
          ),
          Layer.provide(
            Layer.mock(GitManager.GitManager)({
              preparePullRequestThread: (input) =>
                Effect.sync(() => {
                  executed.push(`prepare:${input.mode}`);
                  return {} as never;
                }),
            }),
          ),
          Layer.provide(
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              switchRef: () =>
                Effect.sync(() => {
                  executed.push("switchRef");
                  return {} as never;
                }),
              createRef: (input) =>
                Effect.sync(() => {
                  executed.push(`createRef:${String(input.switchRef ?? false)}`);
                  return {} as never;
                }),
            }),
          ),
        );

        const workflow = yield* GitWorkflowService.GitWorkflowService.pipe(
          Effect.provide(workflowLayer),
        );

        const verifyGuarded = <A, E>(
          label: string,
          run: (options: GitWorkflowService.GitWorkflowCheckoutOptions) => Effect.Effect<A, E>,
        ) =>
          Effect.gen(function* () {
            const turnEntered = yield* Deferred.make<void>();
            const releaseTurn = yield* Deferred.make<void>();
            const beforeEntered = yield* Deferred.make<void>();
            const releaseBefore = yield* Deferred.make<void>();
            let beforeRan = false;

            const turnStart = yield* withTurnStartLease(
              alias,
              Deferred.succeed(turnEntered, undefined).pipe(
                Effect.andThen(Deferred.await(releaseTurn)),
              ),
            ).pipe(Effect.forkChild({ startImmediately: true }));
            yield* Deferred.await(turnEntered);

            const switching = yield* run({
              beforeCheckout: Effect.sync(() => {
                beforeRan = true;
              }).pipe(
                Effect.andThen(Deferred.succeed(beforeEntered, undefined)),
                Effect.andThen(Deferred.await(releaseBefore)),
                Effect.andThen(
                  Effect.fail(
                    new GitCommandError({
                      operation: label,
                      command: "git checkout",
                      cwd: repo,
                      detail: "checkout busy",
                    }),
                  ),
                ),
              ),
            }).pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));

            expect(beforeRan).toBe(false);
            yield* Deferred.succeed(releaseTurn, undefined);
            yield* Fiber.join(turnStart);
            yield* Deferred.await(beforeEntered);
            expect(beforeRan).toBe(true);

            // A new turn start cannot enter while beforeCheckout holds the checkout lease.
            let laterTurnStarted = false;
            const laterTurn = yield* withTurnStartLease(
              repo,
              Effect.sync(() => {
                laterTurnStarted = true;
              }),
            ).pipe(Effect.forkChild({ startImmediately: true }));
            expect(laterTurnStarted).toBe(false);

            yield* Deferred.succeed(releaseBefore, undefined);
            const error = yield* Fiber.join(switching);
            expect(error).toBeInstanceOf(GitCommandError);
            yield* Fiber.join(laterTurn);
            expect(laterTurnStarted).toBe(true);
          });

        yield* verifyGuarded("switchRef", (options) =>
          workflow.switchRef({ cwd: repo, refName: "feature/a" }, options),
        );
        yield* verifyGuarded("createRef", (options) =>
          workflow.createRef({ cwd: repo, refName: "feature/b", switchRef: true }, options),
        );
        yield* verifyGuarded("preparePullRequestThread", (options) =>
          workflow.preparePullRequestThread(
            { cwd: repo, reference: "#42", mode: "local" },
            options,
          ),
        );
        expect(executed).toEqual([]);

        // Non-switching operations bypass the checkout lease and beforeCheckout.
        let skippedBeforeCheckout = true;
        yield* workflow.createRef(
          { cwd: repo, refName: "feature/c", switchRef: false },
          {
            beforeCheckout: Effect.sync(() => {
              skippedBeforeCheckout = false;
            }),
          },
        );
        yield* workflow.preparePullRequestThread(
          { cwd: repo, reference: "#42", mode: "worktree" },
          {
            beforeCheckout: Effect.sync(() => {
              skippedBeforeCheckout = false;
            }),
          },
        );
        expect(skippedBeforeCheckout).toBe(true);
        expect(executed).toEqual(["createRef:false", "prepare:worktree"]);
      }).pipe(Effect.scoped),
  );
});
