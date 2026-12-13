import {
  type AnswerWithSavedSecretInput,
  type SaveSecretInput,
  SAVED_SECRET_METADATA_MAX_LENGTH,
  SAVED_SECRET_NAME_MAX_LENGTH,
  SAVED_SECRET_NOTE_MAX_LENGTH,
  SavedSecretId,
  SavedSecretSummary,
  type UpdateSavedSecretInput,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Aead from "effect/crypto/Aead";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SecretRequests from "./SecretRequests.ts";

const MASTER_KEY = "saved-secrets-master-key";
const INDEX = "saved-secrets-index";
const MAX_ENTRIES = 100;
const algorithm = Aead.aes256Gcm;
const TAG_BYTES = 16;

const indexSchema = Schema.fromJsonString(Schema.Array(SavedSecretSummary));
const decodeIndex = Schema.decodeUnknownEffect(indexSchema);
const encodeIndex = Schema.encodeEffect(indexSchema);
const secretString = Schema.fromJsonString(Schema.String);
const encodeSecret = Schema.encodeEffect(secretString);
const decodeSecret = Schema.decodeEffect(secretString);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const payloadName = (id: string) => `saved-secret-${id}`;
const isId = Schema.is(SavedSecretId);
const canonicalName = (name: string) => name.toLowerCase();
const byRecency = (left: SavedSecretSummary, right: SavedSecretSummary) =>
  (right.lastUsedAt ?? right.updatedAt).localeCompare(left.lastUsedAt ?? left.updatedAt) ||
  right.updatedAt.localeCompare(left.updatedAt) ||
  left.id.localeCompare(right.id);
const now = Effect.map(DateTime.now, DateTime.formatIso);

export class SavedSecretVaultError extends Schema.TaggedError<
  SavedSecretVaultError,
  { readonly brand: unique symbol }
>()("SavedSecretVaultError", { status: Schema.Number, message: Schema.String }) {}

const storageFailure = () =>
  new SavedSecretVaultError({
    status: 500,
    message: "Could not access saved secrets on this host.",
  });
const invalidInput = (message: string) => new SavedSecretVaultError({ status: 400, message });
const duplicateName = () =>
  new SavedSecretVaultError({ status: 409, message: "A saved secret already uses that name." });

const validateName = (value: string) => {
  const name = value.trim();
  return name.length >= 1 && name.length <= SAVED_SECRET_NAME_MAX_LENGTH
    ? Effect.succeed(name)
    : Effect.fail(invalidInput(`Enter a name of 1 to ${SAVED_SECRET_NAME_MAX_LENGTH} characters.`));
};

const validateSecret = (secret: string) =>
  secret.length > 0
    ? Effect.succeed(secret)
    : Effect.fail(invalidInput("Enter a non-empty password."));

const validateMetadata = Effect.fnUntraced(function* ({
  host,
  account,
  note,
}: Pick<UpdateSavedSecretInput, "host" | "account" | "note">) {
  const trimmed = { host: host?.trim(), account: account?.trim(), note: note?.trim() };
  for (const value of [trimmed.host, trimmed.account]) {
    if (value !== undefined && value.length > SAVED_SECRET_METADATA_MAX_LENGTH) {
      return yield* invalidInput("The host or account is too long.");
    }
  }
  if (trimmed.note !== undefined && trimmed.note.length > SAVED_SECRET_NOTE_MAX_LENGTH) {
    return yield* invalidInput("The note is too long.");
  }
  return trimmed;
});

const withMetadata = (fields: {
  readonly host?: string | undefined;
  readonly account?: string | undefined;
  readonly note?: string | undefined;
}) => ({
  ...(fields.host ? { host: fields.host } : {}),
  ...(fields.account ? { account: fields.account } : {}),
  ...(fields.note ? { note: fields.note } : {}),
});

export class SavedSecretVault extends Context.Service<
  SavedSecretVault,
  {
    readonly list: () => Effect.Effect<ReadonlyArray<SavedSecretSummary>, SavedSecretVaultError>;
    readonly save: (
      input: SaveSecretInput,
    ) => Effect.Effect<SavedSecretSummary, SavedSecretVaultError>;
    readonly update: (
      input: UpdateSavedSecretInput & { readonly id: string },
    ) => Effect.Effect<SavedSecretSummary, SavedSecretVaultError>;
    readonly remove: (id: string) => Effect.Effect<void, SavedSecretVaultError>;
    readonly answerPendingRequest: (
      input: AnswerWithSavedSecretInput & { readonly id: string },
    ) => Effect.Effect<
      { readonly ok: true; readonly secret: SavedSecretSummary },
      SavedSecretVaultError
    >;
  }
>()("quixotic-cli/secrets/SavedSecretVault") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const requests = yield* SecretRequests.SecretRequests;
  const aead = yield* Aead.Aead;
  const random = yield* SecureRandom.SecureRandom;
  const lock = yield* Semaphore.make(1);
  const transaction = <A>(effect: Effect.Effect<A, SavedSecretVaultError>) =>
    lock.withPermits(1)(Effect.uninterruptible(effect));

  const encrypt = Effect.fnUntraced(function* (id: string, secret: string) {
    const key = yield* store.getOrCreateRandom(MASTER_KEY, algorithm.keyLength);
    const masterKey = yield* Aead.key(algorithm, key);
    const nonce = yield* random.randomBytes(algorithm.nonceLength);
    const plaintext = textEncoder.encode(yield* encodeSecret(secret));
    const sealed = yield* aead.encrypt(masterKey, plaintext, {
      nonce,
      aad: textEncoder.encode(id),
    });
    const tagOffset = sealed.length - TAG_BYTES;
    // The vault's on-disk layout places the tag before the ciphertext.
    return Buffer.concat([nonce, sealed.subarray(tagOffset), sealed.subarray(0, tagOffset)]);
  }, Effect.mapError(storageFailure));
  const decrypt = Effect.fnUntraced(function* (id: string) {
    const key = yield* store.get(MASTER_KEY).pipe(Effect.flatMap(Effect.fromOption));
    const masterKey = yield* Aead.key(algorithm, key);
    const payload = yield* readPayload(id);
    const nonce = payload.subarray(0, algorithm.nonceLength);
    const tagEnd = algorithm.nonceLength + TAG_BYTES;
    const sealed = Buffer.concat([
      payload.subarray(tagEnd),
      payload.subarray(algorithm.nonceLength, tagEnd),
    ]);
    const plaintext = yield* aead.decrypt(masterKey, sealed, {
      nonce,
      aad: textEncoder.encode(id),
    });
    return yield* decodeSecret(textDecoder.decode(plaintext));
  }, Effect.mapError(storageFailure));
  const readPayload = (id: string) =>
    store
      .get(payloadName(id))
      .pipe(Effect.flatMap(Effect.fromOption), Effect.mapError(storageFailure));

  const readIndex = () =>
    store.get(INDEX).pipe(
      Effect.flatMap((bytes) =>
        Option.isNone(bytes) ? Effect.succeed([]) : decodeIndex(textDecoder.decode(bytes.value)),
      ),
      Effect.mapError(storageFailure),
    );
  const writeIndex = (entries: ReadonlyArray<SavedSecretSummary>) =>
    encodeIndex(entries.toSorted(byRecency)).pipe(
      Effect.flatMap((index) => store.set(INDEX, textEncoder.encode(index))),
      Effect.mapError(storageFailure),
    );
  const findEntry = (entries: ReadonlyArray<SavedSecretSummary>, id: string) => {
    if (!isId(id)) return Effect.fail(invalidInput("Invalid saved secret ID."));
    const entry = entries.find((candidate) => candidate.id === id);
    return entry === undefined
      ? Effect.fail(new SavedSecretVaultError({ status: 404, message: "Saved secret not found." }))
      : Effect.succeed(entry);
  };
  const replaceEntry = (entries: ReadonlyArray<SavedSecretSummary>, entry: SavedSecretSummary) =>
    writeIndex(entries.map((candidate) => (candidate.id === entry.id ? entry : candidate)));

  const rollback = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.catch(() => Effect.logWarning("Could not roll back a saved secret change.")),
    );

  const list = Effect.fn("SavedSecretVault.list")(function* () {
    return (yield* readIndex()).toSorted(byRecency);
  }, lock.withPermits(1));

  const updateEntry = Effect.fnUntraced(function* (
    entries: ReadonlyArray<SavedSecretSummary>,
    existing: SavedSecretSummary,
    input: UpdateSavedSecretInput,
  ) {
    const name = input.name === undefined ? existing.name : yield* validateName(input.name);
    if (
      entries.some(
        (entry) => entry.id !== existing.id && canonicalName(entry.name) === canonicalName(name),
      )
    ) {
      return yield* duplicateName();
    }
    const { host, account, note, ...summary } = existing;
    const metadata = yield* validateMetadata({
      host: input.host ?? host ?? "",
      account: input.account ?? account ?? "",
      note: input.note ?? note ?? "",
    });
    const entry = { ...summary, ...withMetadata(metadata), name, updatedAt: yield* now };
    if (input.secret === undefined) {
      yield* replaceEntry(entries, entry);
    } else {
      const secret = yield* validateSecret(input.secret);
      const previousPayload = yield* readPayload(entry.id);
      const encrypted = yield* encrypt(entry.id, secret);
      yield* store.set(payloadName(entry.id), encrypted).pipe(Effect.mapError(storageFailure));
      yield* replaceEntry(entries, entry).pipe(
        Effect.tapError(() => rollback(store.set(payloadName(entry.id), previousPayload))),
      );
    }
    return entry;
  });

  const save: SavedSecretVault["Service"]["save"] = Effect.fn("SavedSecretVault.save")(function* (
    input,
  ) {
    const name = yield* validateName(input.name);
    const secret = yield* validateSecret(input.secret);
    const entries = yield* readIndex();
    if (entries.some((entry) => canonicalName(entry.name) === canonicalName(name))) {
      return yield* duplicateName();
    }
    const metadata = yield* validateMetadata(input);
    if (entries.length >= MAX_ENTRIES) {
      return yield* new SavedSecretVaultError({
        status: 409,
        message: "This host already has 100 saved secrets.",
      });
    }
    const timestamp = yield* now;
    const id = Hex.encode(yield* random.randomBytes(16));
    const entry = {
      id,
      name,
      ...withMetadata(metadata),
      createdAt: timestamp,
      updatedAt: timestamp,
      lastUsedAt: null,
    };
    const encrypted = yield* encrypt(id, secret);
    yield* store.create(payloadName(id), encrypted).pipe(Effect.mapError(storageFailure));
    yield* writeIndex([...entries, entry]).pipe(
      Effect.tapError(() => rollback(store.remove(payloadName(id)))),
    );
    return entry;
  }, transaction);

  const update: SavedSecretVault["Service"]["update"] = Effect.fn("SavedSecretVault.update")(
    function* (input) {
      if (
        [input.name, input.host, input.account, input.note, input.secret].every(
          (value) => value === undefined,
        )
      ) {
        return yield* invalidInput("Enter a change to the password or its details.");
      }
      const entries = yield* readIndex();
      const existing = yield* findEntry(entries, input.id);
      return yield* updateEntry(entries, existing, input);
    },
    transaction,
  );

  const remove: SavedSecretVault["Service"]["remove"] = Effect.fn("SavedSecretVault.remove")(
    function* (id) {
      const entries = yield* readIndex();
      yield* findEntry(entries, id);
      yield* writeIndex(entries.filter((entry) => entry.id !== id));
      yield* store.remove(payloadName(id)).pipe(
        Effect.mapError(storageFailure),
        Effect.tapError(() => rollback(writeIndex(entries))),
      );
    },
    transaction,
  );

  const answerPendingRequest: SavedSecretVault["Service"]["answerPendingRequest"] = Effect.fn(
    "SavedSecretVault.answerPendingRequest",
  )(function* ({ id, threadId, turnItemId }) {
    const entries = yield* readIndex();
    const existing = yield* findEntry(entries, id);
    const secret = yield* decrypt(id);
    yield* requests.answer({ threadId, turnItemId, answer: { type: "save", secret } }).pipe(
      Effect.mapError(
        (error) =>
          new SavedSecretVaultError({
            status:
              error.reason === "not_found"
                ? 404
                : error.reason === "fields_mismatch"
                  ? 400
                  : error.reason === "already_answered" || error.reason === "agent_stopped"
                    ? 409
                    : 500,
            message: error.message,
          }),
      ),
    );
    const entry = { ...existing, lastUsedAt: yield* now };
    const summary = yield* replaceEntry(entries, entry).pipe(
      Effect.as(entry),
      Effect.catch(() =>
        Effect.logWarning("Could not update the last-used time for a saved secret.").pipe(
          Effect.as(existing),
        ),
      ),
    );
    return { ok: true as const, secret: summary };
  }, transaction);

  return SavedSecretVault.of({ list, save, update, remove, answerPendingRequest });
});

export const layer = Layer.effect(SavedSecretVault, make);
