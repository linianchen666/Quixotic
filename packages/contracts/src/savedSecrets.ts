import * as Schema from "effect/Schema";

import { ThreadId, TurnItemId } from "./baseSchemas.ts";

export const SavedSecretId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/u));
export const SAVED_SECRET_NAME_MAX_LENGTH = 120;
export const SAVED_SECRET_METADATA_MAX_LENGTH = 256;
export const SAVED_SECRET_NOTE_MAX_LENGTH = 1000;

const metadata = {
  host: Schema.optionalKey(Schema.String),
  account: Schema.optionalKey(Schema.String),
  note: Schema.optionalKey(Schema.String),
};

export const SavedSecretSummary = Schema.Struct({
  id: SavedSecretId,
  name: Schema.String,
  ...metadata,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  lastUsedAt: Schema.NullOr(Schema.String),
});
export type SavedSecretSummary = typeof SavedSecretSummary.Type;

export const SaveSecretInput = Schema.Struct({
  name: Schema.String,
  ...metadata,
  secret: Schema.String,
});
export type SaveSecretInput = typeof SaveSecretInput.Type;

export const UpdateSavedSecretInput = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  ...metadata,
  secret: Schema.optionalKey(Schema.String),
});
export type UpdateSavedSecretInput = typeof UpdateSavedSecretInput.Type;

export const AnswerWithSavedSecretInput = Schema.Struct({
  threadId: ThreadId,
  turnItemId: TurnItemId,
});
export type AnswerWithSavedSecretInput = typeof AnswerWithSavedSecretInput.Type;

export class SavedSecretNotFoundError extends Schema.TaggedError<
  SavedSecretNotFoundError,
  { readonly brand: unique symbol }
>()("SavedSecretNotFoundError", { message: Schema.String }, { httpApiStatus: 404 }) {}
