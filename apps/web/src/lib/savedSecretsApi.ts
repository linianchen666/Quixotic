import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentHttpConflictError,
  EnvironmentHttpForbiddenError,
  type AnswerWithSavedSecretInput,
  type EnvironmentId,
  type SaveSecretInput,
  type UpdateSavedSecretInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "../state/query";

type SavedSecretsRequest<A, E, R> = Omit<
  Parameters<typeof executeConnectedEnvironmentHttpRequest<"savedSecrets", A, E, R>>[0],
  "group" | "timeoutMs" | "requestInit"
>;

const requestSavedSecrets = <A, E, R>(
  environmentId: EnvironmentId,
  request: SavedSecretsRequest<A, E, R>,
) =>
  Effect.flatMap(EnvironmentRegistry.EnvironmentRegistry, (registry) =>
    registry.run(
      environmentId,
      executeConnectedEnvironmentHttpRequest({
        ...request,
        group: "savedSecrets",
        timeoutMs: 10_000,
        requestInit: { redirect: "error", cache: "no-store" },
      }),
    ),
  );

const savedSecretsAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime.atom(
    requestSavedSecrets(environmentId, {
      method: "GET",
      url: (urls) => urls.list(),
      request: ({ client, headers }) => client.list({ headers }),
    }),
  ),
);

export function useSavedSecrets(environmentId: EnvironmentId | null) {
  return useEnvironmentQuery(
    environmentId === null ? null : savedSecretsAtom(environmentId),
    useMessages(),
  );
}

type SavedSecretAction = { readonly environmentId: EnvironmentId } & (
  | { readonly type: "save"; readonly payload: SaveSecretInput }
  | { readonly type: "update"; readonly id: string; readonly payload: UpdateSavedSecretInput }
  | { readonly type: "remove"; readonly id: string }
  | { readonly type: "answer"; readonly id: string; readonly payload: AnswerWithSavedSecretInput }
);

function mutate({ environmentId, ...action }: SavedSecretAction) {
  switch (action.type) {
    case "save":
      return requestSavedSecrets(environmentId, {
        method: "POST",
        url: (urls) => urls.save(),
        request: ({ client, headers }) => client.save({ headers, payload: action.payload }),
      }).pipe(Effect.asVoid);
    case "update":
      return requestSavedSecrets(environmentId, {
        method: "PATCH",
        url: (urls) => urls.update({ params: { id: action.id } }),
        request: ({ client, headers }) =>
          client.update({ headers, params: { id: action.id }, payload: action.payload }),
      }).pipe(Effect.asVoid);
    case "remove":
      return requestSavedSecrets(environmentId, {
        method: "DELETE",
        url: (urls) => urls.remove({ params: { id: action.id } }),
        request: ({ client, headers }) => client.remove({ headers, params: { id: action.id } }),
      }).pipe(Effect.asVoid);
    case "answer":
      return requestSavedSecrets(environmentId, {
        method: "POST",
        url: (urls) => urls.answer({ params: { id: action.id } }),
        request: ({ client, headers }) =>
          client.answer({ headers, params: { id: action.id }, payload: action.payload }),
      }).pipe(Effect.asVoid);
  }
}

const isVaultMessage = Schema.is(
  Schema.Union([EnvironmentHttpConflictError, EnvironmentHttpForbiddenError]),
);

export function savedSecretFailureMessage(failure: unknown): string | undefined {
  const cause =
    typeof failure === "object" && failure !== null && "cause" in failure ? failure.cause : failure;
  return isVaultMessage(cause) ? cause.message : undefined;
}

export const mutateSavedSecret = createRuntimeCommand(connectionAtomRuntime, {
  label: "environment-data:saved-secrets:mutate",
  execute: (input: SavedSecretAction, registry) =>
    mutate(input).pipe(
      Effect.tap(() => Effect.sync(() => registry.refresh(savedSecretsAtom(input.environmentId)))),
    ),
});
