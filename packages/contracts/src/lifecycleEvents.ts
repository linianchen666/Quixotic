import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  EventId,
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "./baseSchemas.ts";
import { OrchestrationV2ProviderFailureClass } from "./orchestrationV2.ts";

export const OrchestrationLifecycleStatus = Schema.Literals([
  "running",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "waiting-input",
  "waiting-approval",
  "input-resolved",
]);
export type OrchestrationLifecycleStatus = typeof OrchestrationLifecycleStatus.Type;

export const OrchestrationLifecycleEvent = Schema.Struct({
  sequence: NonNegativeInt,
  eventId: EventId,
  environmentId: EnvironmentId,
  projectId: ProjectId,
  threadId: ThreadId,
  threadTitle: Schema.String,
  parentThreadId: Schema.NullOr(ThreadId),
  isSubagentChild: Schema.Boolean,
  runId: Schema.NullOr(RunId),
  status: OrchestrationLifecycleStatus,
  occurredAt: IsoDateTime,
  errorClass: Schema.optionalKey(Schema.NullOr(OrchestrationV2ProviderFailureClass)),
  errorMessage: Schema.optionalKey(Schema.NullOr(Schema.String)),
  requestId: Schema.optionalKey(Schema.NullOr(RuntimeRequestId)),
  requestKind: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type OrchestrationLifecycleEvent = typeof OrchestrationLifecycleEvent.Type;

export const OrchestrationV2SubscribeLifecycleEventsInput = Schema.Struct({
  afterSequence: Schema.optionalKey(NonNegativeInt),
  threadId: Schema.optionalKey(ThreadId),
  projectId: Schema.optionalKey(ProjectId),
  statuses: Schema.optionalKey(Schema.Array(OrchestrationLifecycleStatus)),
  includeSubagentChildren: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationV2SubscribeLifecycleEventsInput =
  typeof OrchestrationV2SubscribeLifecycleEventsInput.Type;

export const OrchestrationLifecycleStreamItem = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("ready"),
    sequence: NonNegativeInt,
  }),
  Schema.Struct({
    kind: Schema.Literal("lifecycle"),
    sequence: NonNegativeInt,
    event: OrchestrationLifecycleEvent,
  }),
]);
export type OrchestrationLifecycleStreamItem = typeof OrchestrationLifecycleStreamItem.Type;

export class OrchestrationV2LifecycleEventsError extends Schema.TaggedError<OrchestrationV2LifecycleEventsError>()(
  "OrchestrationV2LifecycleEventsError",
  {
    reason: Schema.Literals(["cursor_expired", "cursor_ahead", "stream_failed"]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const LifecycleWebhookSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  url: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  statuses: Schema.optionalKey(Schema.Array(OrchestrationLifecycleStatus)),
  projectIds: Schema.optionalKey(Schema.Array(ProjectId)),
  includeSubagentChildren: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type LifecycleWebhookSettings = typeof LifecycleWebhookSettings.Type;

export const DEFAULT_LIFECYCLE_WEBHOOK_SETTINGS: LifecycleWebhookSettings = {
  enabled: false,
  url: "",
  includeSubagentChildren: false,
};

export const LifecycleWebhookPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  url: Schema.optionalKey(Schema.String),
  statuses: Schema.optionalKey(Schema.Array(OrchestrationLifecycleStatus)),
  projectIds: Schema.optionalKey(Schema.Array(ProjectId)),
  includeSubagentChildren: Schema.optionalKey(Schema.Boolean),
});
export type LifecycleWebhookPatch = typeof LifecycleWebhookPatch.Type;

export const LifecycleWebhookConfigResponse = Schema.Struct({
  enabled: Schema.Boolean,
  url: Schema.String,
  secretConfigured: Schema.Boolean,
  statuses: Schema.optionalKey(Schema.Array(OrchestrationLifecycleStatus)),
  projectIds: Schema.optionalKey(Schema.Array(ProjectId)),
  includeSubagentChildren: Schema.Boolean,
});
export type LifecycleWebhookConfigResponse = typeof LifecycleWebhookConfigResponse.Type;

export const LifecycleWebhookUpdateInput = Schema.Struct({
  ...LifecycleWebhookPatch.fields,
  /** Omit to retain the HMAC key. Clear it with null or an empty string while disabled. */
  secret: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type LifecycleWebhookUpdateInput = typeof LifecycleWebhookUpdateInput.Type;

export const LifecycleWebhookPayload = Schema.Struct({
  type: Schema.Literal("orchestration.lifecycle"),
  event: OrchestrationLifecycleEvent,
});
export type LifecycleWebhookPayload = typeof LifecycleWebhookPayload.Type;
