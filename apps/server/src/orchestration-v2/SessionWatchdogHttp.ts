import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  EnvironmentHttpApi,
  EnvironmentHttpBadRequestError,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { HttpEffect, HttpServerResponse } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { isAutomaticEasyTierSession } from "../auth/EnvironmentAuth.ts";
import { requireEnvironmentScope } from "../auth/http.ts";
import { SessionWatchdog, type WatchdogError } from "./SessionWatchdog.ts";

function toHttpError(error: WatchdogError) {
  return error.reason === "invalid-thread"
    ? new EnvironmentHttpBadRequestError({
        message: "Choose an existing, unarchived conversation.",
      })
    : new EnvironmentHttpInternalServerError({ message: "Could not access the session watchdog." });
}
const read = Effect.gen(function* () {
  yield* HttpEffect.appendPreResponseHandler((_request, response) =>
    Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
  );
  yield* requireEnvironmentScope(AuthOrchestrationReadScope);
});
export const layer = HttpApiBuilder.group(EnvironmentHttpApi, "sessionWatchdog", (handlers) =>
  Effect.gen(function* () {
    const watchdog = yield* SessionWatchdog;
    return handlers
      .handle("get", ({ params }) =>
        read.pipe(Effect.andThen(watchdog.get(params.threadId).pipe(Effect.mapError(toHttpError)))),
      )
      .handle("update", ({ params, payload }) =>
        Effect.gen(function* () {
          yield* read;
          const session = yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          yield* requireEnvironmentScope(AuthSettingsWriteScope);
          if (isAutomaticEasyTierSession(session))
            return yield* new EnvironmentHttpForbiddenError({
              message: "Pair directly before configuring automatic recovery.",
            });
          return yield* watchdog
            .set(params.threadId, payload.enabled)
            .pipe(Effect.mapError(toHttpError));
        }),
      );
  }),
);
