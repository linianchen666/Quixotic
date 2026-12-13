import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import {
  ProjectId,
  SAVED_SECRET_METADATA_MAX_LENGTH,
  SecretRef,
  ThreadId,
  TurnItemId,
  type OrchestrationV2SecretRequestStatus,
  type OrchestrationV2ServerCommand,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SavedSecretVault from "./SavedSecretVault.ts";
import * as SecretRequests from "./SecretRequests.ts";

const projectId = ProjectId.make("project");
const threadId = ThreadId.make("thread");
const turnItemId = TurnItemId.make("password-request");
const fixturePassword = "  fixture password with \t whitespace  ";
const missingId = "a".repeat(32);

const withVault = <A, E, R>(
  test: (commands: ReadonlyArray<OrchestrationV2ServerCommand>) => Effect.Effect<A, E, R>,
) =>
  Effect.suspend(() => {
    const commands: OrchestrationV2ServerCommand[] = [];
    let secretStatus: OrchestrationV2SecretRequestStatus = "pending";
    const thread = Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadRecords: () =>
        Effect.succeed({
          thread: { projectId },
          runs: [{ id: "run", status: "running" }],
          turnItems: [
            {
              id: turnItemId,
              threadId,
              runId: "run",
              nodeId: "node",
              type: "secret_request",
              label: "sudo password",
              reason: "Authorize a privileged command.",
              delivery: "file",
              secretStatus,
            },
          ],
        } as never),
      dispatch: (command) =>
        Effect.sync(() => {
          commands.push(command);
          if (command.type === "secret_request.record") secretStatus = command.secretStatus;
          return {} as never;
        }),
    });
    const resolver = SecretResolver.layer({
      drivers: [],
      secretProviders: Effect.succeed({}),
    });
    const store = ServerSecretStore.layer.pipe(
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "saved-secret-test-" })),
    );
    const requests = SecretRequests.layer.pipe(Layer.provide(Layer.merge(thread, resolver)));
    return test(commands).pipe(
      Effect.provide(
        SavedSecretVault.layer.pipe(
          Layer.provideMerge(requests),
          Layer.provideMerge(store),
          Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
  });

it.effect("stores encrypted values with an owner-only key and removes deleted ciphertext", () =>
  withVault(() =>
    Effect.gen(function* () {
      const vault = yield* SavedSecretVault.SavedSecretVault;
      const store = yield* ServerSecretStore.ServerSecretStore;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      expect(yield* vault.list()).toEqual([]);
      const entry = yield* vault.save({ name: " sudo ", secret: fixturePassword });
      const directory = store.directory!;
      const payloadPath = path.join(directory, `saved-secret-${entry.id}.bin`);
      const keyPath = path.join(directory, "saved-secrets-master-key.bin");
      const before = yield* fs.readFile(payloadPath);
      expect(entry).toMatchObject({ name: "sudo", lastUsedAt: null });
      expect(JSON.stringify(yield* vault.list())).not.toContain(fixturePassword.trim());
      for (const file of yield* fs.readDirectory(directory)) {
        const data = yield* fs.readFile(path.join(directory, file));
        expect(Buffer.from(data).includes(Buffer.from("fixture password"))).toBe(false);
      }
      expect((yield* fs.readFile(keyPath)).byteLength).toBe(32);
      if ((yield* HostProcess.Platform) !== "win32") {
        expect((yield* fs.stat(directory)).mode & 0o777).toBe(0o700);
        expect((yield* fs.stat(keyPath)).mode & 0o777).toBe(0o600);
        expect((yield* fs.stat(payloadPath)).mode & 0o777).toBe(0o600);
      }
      yield* vault.update({ id: entry.id, secret: fixturePassword });
      expect(yield* fs.readFile(payloadPath)).not.toEqual(before);
      yield* vault.remove(entry.id);
      expect(yield* fs.exists(payloadPath)).toBe(false);
      expect(yield* vault.list()).toEqual([]);
      expect((yield* Effect.flip(vault.remove(entry.id))).status).toBe(404);
    }),
  ),
);

it.effect("edits metadata, rotates passwords, and validates names and fields", () =>
  withVault(() =>
    Effect.gen(function* () {
      const vault = yield* SavedSecretVault.SavedSecretVault;
      const entry = yield* vault.save({
        name: "Build access",
        host: " Build machine ",
        account: "Operator role",
        note: "Remove after testing",
        secret: fixturePassword,
      });
      expect(entry).toMatchObject({
        host: "Build machine",
        account: "Operator role",
        note: "Remove after testing",
      });
      const other = yield* vault.save({ name: "Test access", secret: fixturePassword });
      expect(
        (yield* Effect.flip(vault.save({ name: " BUILD ACCESS ", secret: "fixture" }))).status,
      ).toBe(409);
      expect(
        (yield* Effect.flip(vault.update({ id: other.id, name: "build access" }))).status,
      ).toBe(409);
      for (const input of [
        { name: " ", secret: "fixture" },
        { name: "Blank", secret: "" },
        {
          name: "Oversize",
          secret: "fixture",
          host: "x".repeat(SAVED_SECRET_METADATA_MAX_LENGTH + 1),
        },
      ]) {
        expect((yield* Effect.flip(vault.save(input))).status).toBe(400);
      }
      expect((yield* Effect.flip(vault.update({ id: entry.id }))).status).toBe(400);
      yield* TestClock.adjust("1 second");
      const updated = yield* vault.update({
        id: entry.id,
        name: "Build sudo",
        host: "Operations",
        account: "",
        secret: "rotated test password",
      });
      expect(updated).toEqual({
        id: entry.id,
        name: "Build sudo",
        host: "Operations",
        note: "Remove after testing",
        createdAt: entry.createdAt,
        updatedAt: "1970-01-01T00:00:01.000Z",
        lastUsedAt: null,
      });
      expect(yield* vault.list()).toEqual([updated, other]);
      yield* vault.answerPendingRequest({ id: entry.id, threadId, turnItemId });
      const requests = yield* SecretRequests.SecretRequests;
      const saved = yield* requests.saveToFile({ threadId, turnItemId });
      expect(saved).toHaveProperty("file");
      if (!("file" in saved)) return yield* Effect.die("Expected a single password file.");
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.readFileString(saved.file)).toBe("rotated test password");
    }),
  ),
);

it.effect(
  "answers a waiting request without exposing the vault value or allowing direct ref use",
  () =>
    withVault((commands) =>
      Effect.gen(function* () {
        const vault = yield* SavedSecretVault.SavedSecretVault;
        const requests = yield* SecretRequests.SecretRequests;
        const entry = yield* vault.save({ name: "sudo", secret: fixturePassword });
        const directRef = yield* Effect.flip(
          requests.consume({ ref: SecretRef.make(`secret-ref:${entry.id}`), projectId }),
        );
        expect(directRef.reason).toBe("ref_unavailable");
        expect(
          (yield* Effect.flip(vault.answerPendingRequest({ id: missingId, threadId, turnItemId })))
            .status,
        ).toBe(404);
        expect(
          (yield* Effect.flip(
            vault.answerPendingRequest({
              id: entry.id,
              threadId,
              turnItemId: TurnItemId.make("missing"),
            }),
          )).status,
        ).toBe(404);
        expect(yield* vault.list()).toEqual([entry]);
        yield* TestClock.adjust("2 seconds");
        const result = yield* vault.answerPendingRequest({ id: entry.id, threadId, turnItemId });
        expect(result).toEqual({
          ok: true,
          secret: { ...entry, lastUsedAt: "1970-01-01T00:00:02.000Z" },
        });
        expect(yield* vault.list()).toEqual([result.secret]);
        expect(commands).toHaveLength(1);
        expect(JSON.stringify(commands)).not.toContain("fixture password");
        const delivery = yield* requests.saveToFile({ threadId, turnItemId });
        if (!("file" in delivery)) return yield* Effect.die("Expected a single password file.");
        const fs = yield* FileSystem.FileSystem;
        expect(yield* fs.readFileString(delivery.file)).toBe(fixturePassword);
        yield* TestClock.adjust("1 second");
        expect(
          (yield* Effect.flip(vault.answerPendingRequest({ id: entry.id, threadId, turnItemId })))
            .status,
        ).toBe(409);
        expect(yield* vault.list()).toEqual([result.secret]);
      }),
    ),
);

it.effect("rejects ciphertext copied from another vault entry", () =>
  withVault((commands) =>
    Effect.gen(function* () {
      const vault = yield* SavedSecretVault.SavedSecretVault;
      const store = yield* ServerSecretStore.ServerSecretStore;
      const entry = yield* vault.save({ name: "One", secret: fixturePassword });
      const other = yield* vault.save({ name: "Two", secret: "different fixture" });
      const ciphertext = yield* store.get(`saved-secret-${other.id}`);
      if (ciphertext._tag === "None") return yield* Effect.die("Expected ciphertext.");
      yield* store.set(`saved-secret-${entry.id}`, ciphertext.value);
      expect(
        (yield* Effect.flip(vault.answerPendingRequest({ id: entry.id, threadId, turnItemId })))
          .status,
      ).toBe(500);
      expect(commands).toEqual([]);
      expect(yield* vault.list()).toContainEqual(entry);
    }),
  ),
);
