import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { useGT, T } from "gt-react";
import { memo, useRef } from "react";
import { EllipsisIcon, HandshakeIcon, PanelBottomOpenIcon } from "lucide-react";
import { Menu, MenuPopup, MenuTrigger, MenuItem, MenuItemLabel, MenuSeparator } from "../ui/menu";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import { focusRequestedPermission, useComposerMenuProps } from "./composerEventScope";
import { useComposerMenuState } from "./useComposerMenuState";
import { ComposerPermissionsSection, type RuntimeModeOption } from "./ComposerFooterControls";

export const CompactComposerControlsMenu = memo(function CompactComposerControlsMenu(props: {
  runtimeMode: RuntimeMode;
  runtimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  showPermissions: boolean;
  /** Opens the model partner's picker from its own trigger. */
  onOpenModelPartner?: (() => void) | undefined;
  /** Brings back the status tray under the composer; only offered while that tray is collapsed. */
  onRestoreBar?: (() => void) | undefined;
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
            aria-label={gt`More composer controls`}
            data-composer-shortcut={props.showPermissions ? "composer.mode" : undefined}
          />
        }
      >
        <ComposerControlIcon icon={EllipsisIcon} size={size} />
      </MenuTrigger>
      <MenuPopup align="start" {...composerFloatingLayerProps}>
        {props.showPermissions ? (
          <ComposerPermissionsSection
            runtimeMode={props.runtimeMode}
            runtimeModeOptions={props.runtimeModeOptions}
            onRuntimeModeChange={props.onRuntimeModeChange}
          />
        ) : null}
        {props.onOpenModelPartner ? (
          <>
            {props.showPermissions ? <MenuSeparator /> : null}
            <MenuItem className="my-1" onClick={props.onOpenModelPartner}>
              <HandshakeIcon />
              <MenuItemLabel>
                <T>Model partner…</T>
              </MenuItemLabel>
            </MenuItem>
          </>
        ) : null}
        {props.onRestoreBar ? (
          <>
            {props.showPermissions || props.onOpenModelPartner ? <MenuSeparator /> : null}
            <MenuItem className="my-1" onClick={props.onRestoreBar}>
              <PanelBottomOpenIcon />
              <MenuItemLabel>
                <T>Restore compact bar</T>
              </MenuItemLabel>
            </MenuItem>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
});
