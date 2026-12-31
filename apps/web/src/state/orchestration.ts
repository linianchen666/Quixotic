import * as Stream from "effect/Stream";
import { collectInboxEvents, type InboxEvents } from "./needsInput.logic";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts";
import { createOrchestrationEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestration";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentShell } from "./shell";

export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
});

export const threadTitlesRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration:thread-titles-read",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
});

export const lifecycleEvents = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "web-needs-input-lifecycle",
  tag: ORCHESTRATION_V2_WS_METHODS.subscribeLifecycleEvents,
  idleTtlMs: 0,
  transform: (stream) => stream.pipe(Stream.scan((): InboxEvents => [], collectInboxEvents)),
});
