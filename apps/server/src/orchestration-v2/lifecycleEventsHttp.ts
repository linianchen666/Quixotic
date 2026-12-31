import {
  AuthOrchestrationReadScope,
  NonNegativeInt,
  OrchestrationLifecycleStreamItem,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";

import * as SessionStore from "../auth/SessionStore.ts";
import { framedEventStreamResponse } from "../eventStreamResponse.ts";
import { authenticateRawRouteWithScope } from "../http.ts";
import * as SessionLifecycleEvents from "./SessionLifecycleEvents.ts";

const decodeQuery = Schema.decodeUnknownEffect(
  Schema.Struct({
    afterSequence: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(/^\d+$/)).pipe(
        Schema.decodeTo(NonNegativeInt, SchemaTransformation.numberFromString),
      ),
    ),
    threadId: Schema.optionalKey(ThreadId),
  }),
);
const encodeItem = Schema.encodeEffect(Schema.fromJsonString(OrchestrationLifecycleStreamItem));

const errorResponse = (status: number, code: string) =>
  HttpServerResponse.jsonUnsafe({ code }, { status, headers: { "cache-control": "no-store" } });

export const layer = HttpRouter.add(
  "GET",
  "/api/orchestration/events",
  Effect.gen(function* () {
    const session = yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = yield* HttpServerRequest.ParsedSearchParams;
    const lastEventId = request.headers["last-event-id"];
    const input = yield* decodeQuery(
      lastEventId === undefined ? query : { ...query, afterSequence: lastEventId },
    );
    const events = yield* SessionLifecycleEvents.SessionLifecycleEvents;
    const sessions = yield* SessionStore.SessionStore;
    const invalidated = sessions.awaitInvalidation(session.sessionId, session.proofKeyThumbprint);

    // Validate the cursor before committing a 200 response so expired cursors stop reconnecting.
    const [initial, rest] = yield* Stream.peel(
      events.subscribe(input),
      Sink.take<OrchestrationLifecycleStreamItem>(1),
    );
    return framedEventStreamResponse(
      Stream.concat(Stream.fromArray(initial), rest).pipe(
        Stream.mapEffect((item) =>
          encodeItem(item).pipe(
            Effect.map((json) => {
              // Seed EventSource before the first change, but never advance past pending replay.
              const id =
                item.kind === "lifecycle" || input.afterSequence === undefined
                  ? `id: ${item.sequence}\n`
                  : "";
              return `event: ${item.kind}\n${id}data: ${json}\n\n`;
            }),
          ),
        ),
        Stream.interruptWhen(invalidated),
        // Closing on failure lets EventSource resume from the last successfully encoded item.
        Stream.catch(() => Stream.empty),
      ),
    );
  }).pipe(
    Effect.catchTags({
      EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
      EnvironmentInternalError: HttpServerRespondable.toResponse,
      EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
      SchemaError: () => Effect.succeed(errorResponse(400, "invalid_request")),
      OrchestrationV2LifecycleEventsError: ({ reason }) =>
        Effect.succeed(
          errorResponse(
            { cursor_expired: 410, cursor_ahead: 409, stream_failed: 500 }[reason],
            reason,
          ),
        ),
    }),
  ),
);
