import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  EnvironmentHttpApi,
  EnvironmentHttpBadRequestError,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  LifecycleWebhookUpdateInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpEffect, HttpServerResponse } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { isAutomaticEasyTierSession } from "../auth/EnvironmentAuth.ts";
import { requireEnvironmentScope } from "../auth/http.ts";
import * as LifecycleWebhookConfig from "./LifecycleWebhookConfig.ts";

const requireAdmin = Effect.gen(function* () {
  yield* HttpEffect.appendPreResponseHandler((_request, response) =>
    Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
  );
  const session = yield* requireEnvironmentScope(AuthSettingsWriteScope);
  yield* requireEnvironmentScope(AuthAccessWriteScope);
  yield* requireEnvironmentScope(AuthOrchestrationReadScope);
  yield* requireEnvironmentScope(AuthProvidersManageScope);
  if (isAutomaticEasyTierSession(session)) {
    return yield* new EnvironmentHttpForbiddenError({
      message: "Pair directly with this host to manage its lifecycle webhook.",
    });
  }
});

const decodeUpdate = Schema.decodeUnknownEffect(LifecycleWebhookUpdateInput, {
  onExcessProperty: "error",
});

function toHttpError({ reason, message }: LifecycleWebhookConfig.LifecycleWebhookConfigError) {
  return reason === "invalid-url" || reason === "missing-secret"
    ? new EnvironmentHttpBadRequestError({ message })
    : new EnvironmentHttpInternalServerError({ message });
}

export const layer = HttpApiBuilder.group(EnvironmentHttpApi, "lifecycleWebhook", (handlers) =>
  Effect.gen(function* () {
    const config = yield* LifecycleWebhookConfig.LifecycleWebhookConfig;
    return (
      handlers
        .handle("get", () =>
          requireAdmin.pipe(Effect.andThen(config.get.pipe(Effect.mapError(toHttpError)))),
        )
        // Discard request decoding errors before they can include the signing key in a diagnostic.
        .handleRaw("update", ({ request }) =>
          Effect.gen(function* () {
            yield* requireAdmin;
            const input = yield* request.json.pipe(
              Effect.flatMap(decodeUpdate),
              Effect.mapError(
                () =>
                  new EnvironmentHttpBadRequestError({
                    message: "Invalid lifecycle webhook request.",
                  }),
              ),
            );
            return yield* config.update(input).pipe(Effect.mapError(toHttpError));
          }),
        )
    );
  }),
);
