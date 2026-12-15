import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  EnvironmentHttpApi,
  EnvironmentHttpBadRequestError,
  EnvironmentHttpForbiddenError,
  EnvironmentHttpInternalServerError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { isAutomaticEasyTierSession } from "../auth/EnvironmentAuth.ts";
import { requireEnvironmentScope } from "../auth/http.ts";
import { requestUrl } from "../requestUrl.ts";
import { WebMcpConnectorService, type WebMcpConnectorError } from "./WebMcpConnectorService.ts";

function toHttpError({ status, message }: WebMcpConnectorError) {
  switch (status) {
    case 400:
      return new EnvironmentHttpBadRequestError({ message });
    default:
      return new EnvironmentHttpInternalServerError({ message });
  }
}

const fallbackOriginFromRequest = (request: HttpServerRequest.HttpServerRequest) =>
  Option.getOrUndefined(Option.map(requestUrl(request), (url) => url.origin));

const requireDirectAdmin = Effect.gen(function* () {
  const session = yield* requireEnvironmentScope(AuthSettingsWriteScope);
  yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
  if (isAutomaticEasyTierSession(session)) {
    return yield* new EnvironmentHttpForbiddenError({
      message: "Pair directly with this host to manage its Web MCP connector.",
    });
  }
});

const noStore = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    HttpServerResponse.setHeaders(response, {
      "cache-control": "no-store",
      pragma: "no-cache",
    }),
  ),
);

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "webMcpConnector",
  Effect.fnUntraced(function* (handlers) {
    const connector = yield* WebMcpConnectorService;

    return handlers
      .handle("get", ({ request }) =>
        noStore.pipe(
          Effect.andThen(requireDirectAdmin),
          Effect.andThen(
            connector
              .getState(fallbackOriginFromRequest(request))
              .pipe(Effect.mapError(toHttpError)),
          ),
        ),
      )
      .handle("update", ({ payload, request }) =>
        noStore.pipe(
          Effect.andThen(requireDirectAdmin),
          Effect.andThen(
            connector
              .update(payload, fallbackOriginFromRequest(request))
              .pipe(Effect.mapError(toHttpError)),
          ),
        ),
      )
      .handle("rotateToken", ({ request }) =>
        noStore.pipe(
          Effect.andThen(requireDirectAdmin),
          Effect.andThen(
            connector
              .rotateToken(fallbackOriginFromRequest(request))
              .pipe(Effect.mapError(toHttpError)),
          ),
        ),
      )
      .handle("clearAudit", () =>
        noStore.pipe(
          Effect.andThen(requireDirectAdmin),
          Effect.andThen(connector.clearAudit()),
          Effect.as({ cleared: true as const }),
        ),
      );
  }),
);
