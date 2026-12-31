import type {
  LifecycleWebhookConfigResponse,
  LifecycleWebhookSettings,
  LifecycleWebhookUpdateInput,
} from "@t3tools/contracts";
import { isLocalLoopbackHost, isRfc1918Ipv4 } from "@t3tools/shared/hostClassification";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerSettings from "../serverSettings.ts";

const secretName = "lifecycle-webhook-hmac";

export class LifecycleWebhookConfigError extends Schema.TaggedError<LifecycleWebhookConfigError>()(
  "LifecycleWebhookConfigError",
  {
    reason: Schema.Literals([
      "invalid-url",
      "missing-secret",
      "read-settings",
      "read-secret",
      "write-settings",
      "write-secret",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "invalid-url":
        return "Use an HTTPS webhook URL without credentials or a fragment. Local addresses also support HTTP.";
      case "missing-secret":
        return "Set a signing secret before enabling the lifecycle webhook.";
      default:
        return "Could not access the lifecycle webhook configuration.";
    }
  }
}

interface Delivery {
  readonly settings: LifecycleWebhookSettings;
  readonly secret: Uint8Array | null;
}

function validDestination(value: string) {
  const url = URL.parse(value);
  if (!url || url.username || url.password || value.includes("#")) return false;
  return (
    url.protocol === "https:" ||
    (url.protocol === "http:" && (isLocalLoopbackHost(url.hostname) || isRfc1918Ipv4(url.hostname)))
  );
}

function validate({ settings, secret }: Delivery) {
  if (!validDestination(settings.url)) {
    return Effect.fail(new LifecycleWebhookConfigError({ reason: "invalid-url" }));
  }
  if (settings.enabled && !secret?.byteLength) {
    return Effect.fail(new LifecycleWebhookConfigError({ reason: "missing-secret" }));
  }
  return Effect.void;
}

const toResponse = ({ settings, secret }: Delivery): LifecycleWebhookConfigResponse => ({
  ...settings,
  secretConfigured: Boolean(secret?.byteLength),
});

export class LifecycleWebhookConfig extends Context.Service<
  LifecycleWebhookConfig,
  {
    readonly get: Effect.Effect<LifecycleWebhookConfigResponse, LifecycleWebhookConfigError>;
    readonly getDelivery: Effect.Effect<Delivery, LifecycleWebhookConfigError>;
    readonly update: (
      input: LifecycleWebhookUpdateInput,
    ) => Effect.Effect<LifecycleWebhookConfigResponse, LifecycleWebhookConfigError>;
  }
>()("quixotic-cli/orchestration-v2/LifecycleWebhookConfig") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const store = yield* ServerSecretStore.ServerSecretStore;
  const lock = yield* Semaphore.make(1);

  const snapshot = Effect.gen(function* () {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) => new LifecycleWebhookConfigError({ reason: "read-settings", cause }),
      ),
    );
    const secret = yield* store
      .get(secretName)
      .pipe(
        Effect.mapError(
          (cause) => new LifecycleWebhookConfigError({ reason: "read-secret", cause }),
        ),
      );
    return { settings: current.lifecycleWebhook, secret: Option.getOrNull(secret) };
  });

  const writeSecret = (secret: Uint8Array | null) =>
    (secret === null ? store.remove(secretName) : store.set(secretName, secret)).pipe(
      Effect.mapError(
        (cause) => new LifecycleWebhookConfigError({ reason: "write-secret", cause }),
      ),
    );

  const update = Effect.fn("LifecycleWebhookConfig.update")(
    function* ({ secret, ...patch }: LifecycleWebhookUpdateInput) {
      const previous = yield* snapshot;
      const next = {
        settings: { ...previous.settings, ...patch },
        secret:
          secret === undefined ? previous.secret : secret ? new TextEncoder().encode(secret) : null,
      };
      if (next.settings.enabled || patch.url) yield* validate(next);
      if (secret !== undefined) yield* writeSecret(next.secret);
      const saved = yield* settings.updateSettings({ lifecycleWebhook: patch }).pipe(
        Effect.mapError(
          (cause) => new LifecycleWebhookConfigError({ reason: "write-settings", cause }),
        ),
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            if (secret !== undefined) yield* writeSecret(previous.secret);
            return yield* Effect.failCause(cause);
          }),
        ),
      );
      return toResponse({ settings: saved.lifecycleWebhook, secret: next.secret });
    },
    Effect.uninterruptible,
    lock.withPermits(1),
  );

  return LifecycleWebhookConfig.of({
    get: snapshot.pipe(Effect.map(toResponse), lock.withPermits(1)),
    getDelivery: snapshot.pipe(
      Effect.tap((current) => (current.settings.enabled ? validate(current) : Effect.void)),
      lock.withPermits(1),
    ),
    update,
  });
});

export const layer = Layer.effect(LifecycleWebhookConfig, make);
