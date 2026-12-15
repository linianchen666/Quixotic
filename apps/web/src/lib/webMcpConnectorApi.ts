import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import {
  EnvironmentHttpBadRequestError,
  EnvironmentHttpForbiddenError,
  type EnvironmentId,
  type UpdateWebMcpConnectorInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironmentQuery } from "../state/query";

type WebMcpRequest<A, E, R> = Omit<
  Parameters<typeof executeConnectedEnvironmentHttpRequest<"webMcpConnector", A, E, R>>[0],
  "group" | "timeoutMs" | "requestInit"
>;

const requestWebMcpConnector = <A, E, R>(
  environmentId: EnvironmentId,
  request: WebMcpRequest<A, E, R>,
) =>
  Effect.flatMap(EnvironmentRegistry.EnvironmentRegistry, (registry) =>
    registry.run(
      environmentId,
      executeConnectedEnvironmentHttpRequest({
        ...request,
        group: "webMcpConnector",
        timeoutMs: 10_000,
        requestInit: { redirect: "error", cache: "no-store" },
      }),
    ),
  );

const webMcpConnectorAtom = Atom.family((environmentId: EnvironmentId) =>
  connectionAtomRuntime.atom(
    requestWebMcpConnector(environmentId, {
      method: "GET",
      url: (urls) => urls.get(),
      request: ({ client, headers }) => client.get({ headers }),
    }),
  ),
);

export function useWebMcpConnector(environmentId: EnvironmentId | null) {
  return useEnvironmentQuery(
    environmentId === null ? null : webMcpConnectorAtom(environmentId),
    useMessages(),
  );
}

type WebMcpAction = { readonly environmentId: EnvironmentId } & (
  | { readonly type: "update"; readonly payload: UpdateWebMcpConnectorInput }
  | { readonly type: "rotateToken" }
  | { readonly type: "clearAudit" }
);

function mutate({ environmentId, ...action }: WebMcpAction) {
  switch (action.type) {
    case "update":
      return requestWebMcpConnector(environmentId, {
        method: "PATCH",
        url: (urls) => urls.update(),
        request: ({ client, headers }) => client.update({ headers, payload: action.payload }),
      }).pipe(Effect.asVoid);
    case "rotateToken":
      return requestWebMcpConnector(environmentId, {
        method: "POST",
        url: (urls) => urls.rotateToken(),
        request: ({ client, headers }) => client.rotateToken({ headers }),
      }).pipe(Effect.asVoid);
    case "clearAudit":
      return requestWebMcpConnector(environmentId, {
        method: "DELETE",
        url: (urls) => urls.clearAudit(),
        request: ({ client, headers }) => client.clearAudit({ headers }),
      }).pipe(Effect.asVoid);
  }
}

const isConnectorErrorMessage = Schema.is(
  Schema.Union([EnvironmentHttpBadRequestError, EnvironmentHttpForbiddenError]),
);

export function webMcpConnectorFailureMessage(failure: unknown): string | undefined {
  const cause =
    typeof failure === "object" && failure !== null && "cause" in failure ? failure.cause : failure;
  return isConnectorErrorMessage(cause) ? cause.message : undefined;
}

export const mutateWebMcpConnector = createRuntimeCommand(connectionAtomRuntime, {
  label: "environment-data:web-mcp-connector:mutate",
  execute: (input: WebMcpAction, registry) =>
    mutate(input).pipe(
      Effect.tap(() =>
        Effect.sync(() => registry.refresh(webMcpConnectorAtom(input.environmentId))),
      ),
    ),
});
