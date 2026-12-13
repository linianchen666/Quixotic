import {
  AnswerWithSavedSecretInput,
  AuthOrchestrationOperateScope,
  EnvironmentHttpApi,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpBadRequestError,
  EnvironmentHttpConflictError,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
  SavedSecretNotFoundError,
  SaveSecretInput,
  UpdateSavedSecretInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { isAutomaticEasyTierSession } from "../auth/EnvironmentAuth.ts";
import { requireEnvironmentScope } from "../auth/http.ts";
import { SavedSecretVault, type SavedSecretVaultError } from "./SavedSecretVault.ts";

const readBody = <A, E>(
  request: HttpServerRequest.HttpServerRequest,
  decode: (input: unknown) => Effect.Effect<A, E>,
) =>
  request.json.pipe(
    Effect.flatMap(decode),
    Effect.mapError(
      () => new EnvironmentHttpBadRequestError({ message: "Invalid saved secret request." }),
    ),
  );

const decodeSave = Schema.decodeUnknownEffect(SaveSecretInput);
const decodeUpdate = Schema.decodeUnknownEffect(UpdateSavedSecretInput);
const decodeAnswer = Schema.decodeUnknownEffect(AnswerWithSavedSecretInput);

function toHttpError({ status, message }: SavedSecretVaultError) {
  switch (status) {
    case 400:
      return new EnvironmentHttpBadRequestError({ message });
    case 404:
      return new SavedSecretNotFoundError({ message });
    case 409:
      return new EnvironmentHttpConflictError({ message });
    default:
      return new EnvironmentHttpInternalServerError({ message });
  }
}

export const layerNoStore = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const path = request.url.split("?", 1)[0];
      if (path === "/api/saved-secrets" || path?.startsWith("/api/saved-secrets/")) {
        yield* HttpEffect.appendPreResponseHandler((_request, response) =>
          Effect.succeed(HttpServerResponse.setHeader(response, "cache-control", "no-store")),
        );
      }
      return yield* httpEffect;
    }),
  { global: true },
);

export const layer = HttpApiBuilder.group(EnvironmentHttpApi, "savedSecrets", (handlers) =>
  Effect.gen(function* () {
    const vault = yield* SavedSecretVault;
    const requireOperate = Effect.gen(function* () {
      const session = yield* EnvironmentAuthenticatedPrincipal;
      if (isAutomaticEasyTierSession(session)) {
        return yield* new EnvironmentHttpForbiddenError({
          message: "Pair directly with this host to use its saved passwords.",
        });
      }
      yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
    });

    return (
      handlers
        .handle("list", () =>
          Effect.gen(function* () {
            yield* requireOperate;
            const secrets = yield* vault.list().pipe(Effect.mapError(toHttpError));
            return { secrets };
          }),
        )
        // Drop body decode errors before they can retain password input in a diagnostic.
        .handleRaw("save", ({ request }) =>
          Effect.gen(function* () {
            yield* requireOperate;
            const input = yield* readBody(request, decodeSave);
            const secret = yield* vault.save(input).pipe(Effect.mapError(toHttpError));
            return { secret };
          }),
        )
        .handleRaw("update", ({ params: { id }, request }) =>
          Effect.gen(function* () {
            yield* requireOperate;
            const input = yield* readBody(request, decodeUpdate);
            const secret = yield* vault.update({ ...input, id }).pipe(Effect.mapError(toHttpError));
            return { secret };
          }),
        )
        .handle("remove", ({ params: { id } }) =>
          Effect.gen(function* () {
            yield* requireOperate;
            yield* vault.remove(id).pipe(Effect.mapError(toHttpError));
            return { deleted: true as const };
          }),
        )
        .handleRaw("answer", ({ params: { id }, request }) =>
          Effect.gen(function* () {
            yield* requireOperate;
            const input = yield* readBody(request, decodeAnswer);
            return yield* vault
              .answerPendingRequest({ ...input, id })
              .pipe(Effect.mapError(toHttpError));
          }),
        )
    );
  }),
);
