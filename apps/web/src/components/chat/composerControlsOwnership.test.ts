import { describe, expect, it } from "vite-plus/test";

import { resolveComposerControlsOwnership } from "./composerControlsOwnership";

const base = {
  matchesDefault: true,
  collapsed: false,
  measuredHiddenBlockCount: 0,
};

describe("resolveComposerControlsOwnership", () => {
  it("hides the chip at the default and lets the model picker answer composer.mode", () => {
    const result = resolveComposerControlsOwnership(base);
    expect(result).toMatchObject({
      accessDisplay: "hidden",
      showModeBlock: false,
      hiddenBlockIds: [],
      pickerOwnsModeShortcut: true,
    });
  });

  it("shows a labelled chip that owns composer.mode when the mode differs", () => {
    const result = resolveComposerControlsOwnership({ ...base, matchesDefault: false });
    expect(result).toMatchObject({
      accessDisplay: "label",
      showModeBlock: true,
      pickerOwnsModeShortcut: false,
    });
  });

  it("gives an overflowed chip's Permissions to the overflow menu", () => {
    const result = resolveComposerControlsOwnership({
      ...base,
      matchesDefault: false,
      measuredHiddenBlockCount: 1,
    });
    expect(result.hiddenBlockIds).toEqual(["mode"]);
    expect(result.overflowShowsPermissions).toBe(true);
    expect(result.pickerOwnsModeShortcut).toBe(false);
  });

  it("shows the non-default chip as an icon in the compacted row", () => {
    const result = resolveComposerControlsOwnership({
      ...base,
      matchesDefault: false,
      collapsed: true,
    });
    expect(result.accessDisplay).toBe("icon");
  });

  it("overflows permissions before the account switcher on narrow widths, then moves account into overflow", () => {
    const modeOnlyHidden = resolveComposerControlsOwnership({
      ...base,
      matchesDefault: false,
      showAccount: true,
      measuredHiddenBlockCount: 1,
    });
    expect(modeOnlyHidden.hiddenBlockIds).toEqual(["mode"]);
    expect(modeOnlyHidden.overflowShowsPermissions).toBe(true);
    expect(modeOnlyHidden.overflowShowsAccount).toBe(false);

    const bothHidden = resolveComposerControlsOwnership({
      ...base,
      matchesDefault: false,
      showAccount: true,
      measuredHiddenBlockCount: 2,
    });
    expect(bothHidden.hiddenBlockIds).toEqual(["account", "mode"]);
    expect(bothHidden.overflowShowsPermissions).toBe(true);
    expect(bothHidden.overflowShowsAccount).toBe(true);

    const accountOnlyHidden = resolveComposerControlsOwnership({
      ...base,
      matchesDefault: true,
      showAccount: true,
      measuredHiddenBlockCount: 1,
    });
    expect(accountOnlyHidden.hiddenBlockIds).toEqual(["account"]);
    expect(accountOnlyHidden.overflowShowsAccount).toBe(true);
    expect(accountOnlyHidden.overflowShowsPermissions).toBe(false);
  });
});
