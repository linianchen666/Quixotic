import type { ProviderInstanceId, RuntimeMode } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { memo, useRef } from "react";
import { EllipsisIcon } from "lucide-react";
import { Menu, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import type { AccountSwitcherState } from "./accountSwitcher.logic";
import { ComposerAccountList } from "./ComposerAccountSwitcher";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import { focusRequestedPermission, useComposerMenuProps } from "./composerEventScope";
import { useComposerMenuState } from "./useComposerMenuState";
import { ComposerPermissionsSection, type RuntimeModeOption } from "./ComposerFooterControls";

export const CompactComposerControlsMenu = memo(function CompactComposerControlsMenu(props: {
  runtimeMode: RuntimeMode;
  runtimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  showPermissions: boolean;
  showAccount?: boolean;
  accountSwitcherState?: AccountSwitcherState | undefined;
  onRequestAccountSwitch?: ((instanceId: ProviderInstanceId) => void) | undefined;
  onOpenModelPicker?: (() => void) | undefined;
  size?: "sm" | "xs";
  /** Close the portaled popup when its trigger hides. */
  hidden?: boolean;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
}) {
  const gt = useGT();
  const composerFloatingLayerProps = useComposerMenuProps();
  const size = props.size ?? "sm";
  const [open, setOpen] = useComposerMenuState(props.hidden);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const showAccountSection =
    props.showAccount === true &&
    props.accountSwitcherState?.visible === true &&
    props.onRequestAccountSwitch !== undefined &&
    props.onOpenModelPicker !== undefined;

  return (
    <Menu
      open={open}
      onOpenChange={setOpen}
      onOpenChangeComplete={(isOpen) => focusRequestedPermission(isOpen, triggerRef.current)}
    >
      <MenuTrigger
        render={
          <ComposerControl
            ref={triggerRef}
            size={size}
            className="shrink-0"
            aria-label={gt("More composer controls")}
            data-composer-shortcut={props.showPermissions ? "composer.mode" : undefined}
          />
        }
      >
        <ComposerControlIcon icon={EllipsisIcon} size={size} />
      </MenuTrigger>
      <MenuPopup align="start" {...composerFloatingLayerProps}>
        {showAccountSection &&
        props.accountSwitcherState &&
        props.onRequestAccountSwitch &&
        props.onOpenModelPicker ? (
          <div className="px-1.5 py-1">
            <ComposerAccountList
              state={props.accountSwitcherState}
              onRequestSwitch={props.onRequestAccountSwitch}
              onOpenModelPicker={props.onOpenModelPicker}
              onCloseMenu={() => setOpen(false)}
            />
          </div>
        ) : null}
        {showAccountSection && props.showPermissions ? <MenuSeparator /> : null}
        {props.showPermissions ? (
          <ComposerPermissionsSection
            runtimeMode={props.runtimeMode}
            runtimeModeOptions={props.runtimeModeOptions}
            onRuntimeModeChange={props.onRuntimeModeChange}
          />
        ) : null}
      </MenuPopup>
    </Menu>
  );
});
