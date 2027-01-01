import { lifecycleEvents } from "./orchestration";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentSummaries } from "./presentation";
import { environmentShell } from "./shell";
import { environmentThreadShells } from "./threads";
import { environmentInbox, type InboxItem, type InboxMachine } from "./needsInput.logic";

export const inboxOpenAtom = Atom.make(false).pipe(Atom.withLabel("web-needs-input-open"));

const machinesAtom = Atom.make((get) => {
  const enabled = get(environmentSummaries.environmentsAtom).filter((entry) => entry.isEnabled);
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const { environmentLabel } of enabled) {
    if (names.has(environmentLabel)) duplicates.add(environmentLabel);
    names.add(environmentLabel);
  }
  return new Map(
    enabled.map(
      ({ environmentId, environmentLabel, connectionState }) =>
        [
          environmentId,
          {
            label: duplicates.has(environmentLabel)
              ? `${environmentLabel} · ${environmentId}`
              : environmentLabel,
            connected: connectionState === "connected",
          },
        ] as const,
    ),
  );
});

const itemsForEnvironment = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const environment = get(machinesAtom).get(environmentId);
    if (!environment?.connected) return null;
    const shell = get(environmentShell.stateValueAtom(environmentId));
    if (shell.status !== "live" || Option.isNone(shell.snapshot)) return null;
    // A fresh shell covers the reconnect gap, including archive, settle and delete.
    const events = get(
      lifecycleEvents({ environmentId, input: { includeSubagentChildren: true } }),
    );
    return environmentInbox(
      environmentId,
      environment.label,
      shell.snapshot.value,
      AsyncResult.getOrElse(events, () => []),
      get(environmentThreadShells.hiddenThreadKeysAtom),
    );
  }).pipe(Atom.setIdleTTL(0)),
);

export const needsInputAtom = Atom.make((get) => {
  const items: InboxItem[] = [];
  const unavailable: string[] = [];
  const machines: InboxMachine[] = [];
  for (const [environmentId, environment] of get(machinesAtom)) {
    const rows = get(itemsForEnvironment(environmentId));
    const available = rows !== null;
    machines.push({ environmentId, label: environment.label, available });
    if (rows === null) unavailable.push(environment.label);
    else items.push(...rows);
  }
  items.sort((left, right) => right.time - left.time || left.key.localeCompare(right.key));
  return { items, unavailable, machines };
}).pipe(Atom.withLabel("web-needs-input"));
