import type { SavedSecretSummary } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { rankSavedSecretsForRequest } from "./savedSecretMatching";

const entry = (
  name: string,
  details?: Pick<SavedSecretSummary, "host" | "account" | "note">,
): SavedSecretSummary => ({
  id: name,
  name,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
  lastUsedAt: null,
  ...details,
});

describe("rankSavedSecretsForRequest", () => {
  it("prefers a normalized label match for recurring sudo prompts", () => {
    const exact = entry("ＳＵＤＯ-password");
    const alias = entry("sudo");
    const partial = entry("sudo for maintenance");
    const unrelated = entry("Console access");
    expect(
      rankSavedSecretsForRequest([unrelated, partial, alias, exact], {
        label: "Sudo password",
        reason: "Run a privileged command.",
      }),
    ).toEqual([exact, alias, partial, unrelated]);
  });

  it("uses the requested host and the account to rank otherwise similar entries", () => {
    const exact = entry("Operator login", { host: "Build machine", account: "Operator" });
    const otherAccount = entry("Release login", { host: "Build machine", account: "Release" });
    const otherHost = entry("Console login", { host: "Test machine", account: "Operator" });
    const entries = [otherHost, otherAccount, exact];
    const prompt = { label: "Log in", reason: "Use the operator account on the build machine." };
    expect(rankSavedSecretsForRequest(entries, prompt)).toEqual([exact, otherAccount, otherHost]);
    expect(rankSavedSecretsForRequest(entries, prompt, "TEST MACHINE")[0]).toBe(otherHost);
  });

  it("uses credential kind in the prompt details and preserves incoming order for ties", () => {
    const newest = entry("Primary credential");
    const older = entry("Secondary credential", { note: "sudo password" });
    const token = entry("API token");
    const secrets = [newest, older, token];
    expect(
      rankSavedSecretsForRequest(secrets, { label: "Authorize", placeholder: "Paste API token" }),
    ).toEqual([token, newest, older]);
    expect(rankSavedSecretsForRequest(secrets, { label: "Authorize" })).toEqual(secrets);
  });
});
