import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import {
  finishRelayClientInstall,
  readRelayClientInstallDialogState,
  requestRelayClientInstallConfirmation,
  resetRelayClientInstallDialogForTests,
} from "../../cloud/relayClientInstallDialog";
import { RelayClientInstallDialog } from "./RelayClientInstallDialog";

describe("Relay client install confirmation", () => {
  it("does not expose the prompt in a build without Relay configuration", async () => {
    vi.stubEnv("VITE_T3CODE_RELAY_URL", undefined);
    try {
      void requestRelayClientInstallConfirmation("2026.10.0");
      await using _screen = await render(<RelayClientInstallDialog />);
      await expect
        .element(page.getByRole("dialog", { name: "Install relay client?" }))
        .not.toBeInTheDocument();
    } finally {
      resetRelayClientInstallDialogForTests();
      vi.unstubAllEnvs();
    }
  });

  it.each([
    { button: "Download and install", accepted: true },
    { button: "Cancel", accepted: false },
  ])("keeps installation pending until the user chooses $button", async ({ button, accepted }) => {
    vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_example");
    vi.stubEnv("VITE_CLERK_JWT_TEMPLATE", "t3-relay");
    vi.stubEnv("VITE_T3CODE_RELAY_URL", "https://relay.example.test");
    try {
      await using _screen = await render(<RelayClientInstallDialog />);
      const onDecision = vi.fn<(accepted: boolean) => void>();
      const decision = requestRelayClientInstallConfirmation("2026.10.0");
      void decision.then(onDecision);

      const prompt = page.getByRole("dialog", { name: "Install relay client?" });
      await expect.element(prompt).toBeVisible();
      expect(onDecision).not.toHaveBeenCalled();

      await prompt.getByRole("button", { name: button }).click();
      await expect(decision).resolves.toBe(accepted);

      if (accepted) {
        await expect
          .element(page.getByRole("dialog", { name: "Installing relay client" }))
          .toBeVisible();
        finishRelayClientInstall();
      }
      await vi.waitFor(() => expect(readRelayClientInstallDialogState().status).toBe("idle"));
    } finally {
      resetRelayClientInstallDialogForTests();
      vi.unstubAllEnvs();
    }
  });
});
