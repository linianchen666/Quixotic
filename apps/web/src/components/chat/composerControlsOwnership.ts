/**
 * Where the permissions chip and account switcher show, which trailing blocks overflow, and which
 * control answers the composer.mode shortcut. The model picker's footer always holds Permissions,
 * so the chip only shows while the mode differs from the default. The rule: composer.mode has one
 * target.
 */
export function resolveComposerControlsOwnership(input: {
  /** Permissions hide while the mode is the default, or while the new-thread strip names it. */
  readonly matchesDefault: boolean;
  readonly collapsed: boolean;
  readonly showAccount?: boolean;
  /** How many trailing blocks the width measurement moved into the overflow menu. */
  readonly measuredHiddenBlockCount: number;
}) {
  const accessDisplay = input.matchesDefault
    ? ("hidden" as const)
    : input.collapsed
      ? ("icon" as const)
      : ("label" as const);
  const showAccountBlock = input.showAccount === true;
  const showModeBlock = accessDisplay !== "hidden";
  const blockIds: Array<"account" | "mode"> = [
    ...(showAccountBlock ? (["account"] as const) : []),
    ...(showModeBlock ? (["mode"] as const) : []),
  ];
  const hiddenCount = Math.min(Math.max(0, input.measuredHiddenBlockCount), blockIds.length);
  const hiddenBlockIds = hiddenCount > 0 ? blockIds.slice(blockIds.length - hiddenCount) : [];
  const accountHidden = hiddenBlockIds.includes("account");
  const modeHidden = hiddenBlockIds.includes("mode");
  const overflowShowsAccount = accountHidden;
  const overflowShowsPermissions = modeHidden;
  return {
    accessDisplay,
    showAccountBlock,
    showModeBlock,
    hiddenBlockCount: hiddenBlockIds.length,
    hiddenBlockIds,
    overflowShowsAccount,
    overflowShowsPermissions,
    /** Without a visible chip or an overflow menu holding it, the model picker answers composer.mode. */
    pickerOwnsModeShortcut: !overflowShowsPermissions && (accessDisplay === "hidden" || modeHidden),
  };
}
