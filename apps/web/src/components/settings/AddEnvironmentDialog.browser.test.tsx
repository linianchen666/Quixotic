import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { useState } from "react";
import { page, userEvent } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  connectPairing: vi.fn<
    (input: {
      readonly host: string;
      readonly pairingCode: string;
    }) => Promise<AtomCommandResult<void, Error>>
  >(async () => AsyncResult.success(undefined)),
}));

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: unknown) => command) as never,
}));
vi.mock(import("~/connection/onboarding"), async (original) => ({
  ...(await original()),
  connectPairing: mocks.connectPairing as never,
}));

import { AddEnvironmentDialog } from "./AddEnvironmentDialog";

function Owner() {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <AppAtomRegistryProvider>
      <AddEnvironmentDialog
        open={open}
        routeTarget={null}
        error={error}
        savedEnvironments={[]}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          // The real ConnectionsSettings owner clears its controlled error on close.
          if (!nextOpen) setError(null);
        }}
        onErrorChange={setError}
      />
    </AppAtomRegistryProvider>
  );
}

describe("AddEnvironmentDialog", () => {
  const trigger = () => page.getByRole("button", { name: "Add environment", exact: true });
  const dialog = () => page.getByRole("dialog");
  const host = () => dialog().getByRole("textbox", { name: "Host", exact: true });
  const pairingCode = () => dialog().getByRole("textbox", { name: "Pairing code", exact: true });
  const submit = () => dialog().getByRole("button", { name: "Add environment", exact: true });

  it("pairs with a remote host and clears both inputs after close", async () => {
    mocks.connectPairing.mockClear();
    await using _screen = await render(<Owner />);

    await userEvent.click(trigger());
    await userEvent.fill(host(), "203.0.113.10:3773");
    await userEvent.fill(pairingCode(), "PAIRCODE-ONE");
    await userEvent.click(submit());

    expect(mocks.connectPairing).toHaveBeenCalledExactlyOnceWith({
      host: "203.0.113.10:3773",
      pairingCode: "PAIRCODE-ONE",
    });

    await expect.element(dialog()).not.toBeInTheDocument();
    await userEvent.click(trigger());
    await expect.element(host()).toHaveValue("");
    await expect.element(pairingCode()).toHaveValue("");
  });

  it("shows pairing errors and resets them when dismissed", async () => {
    mocks.connectPairing.mockClear();
    mocks.connectPairing.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Invalid pairing code"))),
    );
    await using _screen = await render(<Owner />);

    await userEvent.click(trigger());
    await userEvent.fill(host(), "10.126.126.10:3773");
    await userEvent.fill(pairingCode(), "PAIRCODE-TWO");
    await userEvent.click(submit());

    expect(mocks.connectPairing).toHaveBeenCalledExactlyOnceWith({
      host: "10.126.126.10:3773",
      pairingCode: "PAIRCODE-TWO",
    });
    await expect.element(dialog().getByText("Invalid pairing code")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await expect.element(dialog()).not.toBeInTheDocument();
    await userEvent.click(trigger());
    await expect.element(dialog().getByText("Invalid pairing code")).not.toBeInTheDocument();
  });
});
