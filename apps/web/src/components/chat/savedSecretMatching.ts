import type { SavedSecretSummary } from "@t3tools/contracts";

const words = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];

export function rankSavedSecretsForRequest(
  secrets: ReadonlyArray<SavedSecretSummary>,
  prompt: {
    readonly label: string;
    readonly reason?: string;
    readonly placeholder?: string | undefined;
  },
  requestHost?: string,
): ReadonlyArray<SavedSecretSummary> {
  const labelWords = words(prompt.label);
  const labelText = labelWords.join(" ");
  const labelSet = new Set(labelWords);
  const details = new Set(words([prompt.reason, prompt.placeholder].join(" ")));
  const promptWords = new Set([...labelWords, ...details]);

  const labelScore = (alias: string) => {
    const name = words(alias);
    if (name.length === 0) return 0;
    if (name.join(" ") === labelText) return 5;
    if (name.every((word) => labelSet.has(word))) return 4;
    if (name.every((word) => promptWords.has(word))) return 3;
    if (name.some((word) => labelSet.has(word))) return 2;
    if (name.some((word) => details.has(word))) return 1;
    return 0;
  };

  const score = ({ name, host, account }: SavedSecretSummary) => {
    const hostWords = words(host ?? "");
    const hostScore =
      hostWords.length > 0 &&
      (requestHost?.toLowerCase() === host?.toLowerCase() ||
        (requestHost === undefined && hostWords.every((word) => promptWords.has(word))))
        ? 6
        : 0;
    const accountWords = words(account ?? "");
    const accountScore =
      accountWords.length > 0 && accountWords.every((word) => promptWords.has(word)) ? 1 : 0;
    return hostScore + labelScore(name) + accountScore;
  };

  // Preserve the vault's most-recent-first order when the prompt gives no preference.
  return secrets
    .map((secret) => ({ secret, score: score(secret) }))
    .toSorted((left, right) => right.score - left.score)
    .map(({ secret }) => secret);
}
