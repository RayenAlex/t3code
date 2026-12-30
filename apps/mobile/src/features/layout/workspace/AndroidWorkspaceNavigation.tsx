import { View, type ViewProps } from "react-native";

export interface GlassSourceProps extends ViewProps {
  readonly scopeId: string;
  readonly active: boolean;
}

export interface GlassOrbProps extends ViewProps {
  readonly scopeId: string;
  readonly dark: boolean;
  readonly barTop: number;
  readonly barMid: number;
  readonly barBottom: number;
  readonly borderColor: number;
  readonly ringColor: number;
}

export function GlassSource(props: GlassSourceProps) {
  return <View style={props.style}>{props.children}</View>;
}

export function GlassOrb(_props: GlassOrbProps) {
  return null;
}

export function nativeGlassColor(_value: string) {
  return 0;
}

export function AndroidWorkspaceNavigation(_props: {
  readonly onNewThread: () => void;
  readonly rail?: boolean;
  readonly floating?: boolean;
  readonly fillWidth?: boolean;
  readonly paneWidth?: number;
  readonly glassScopeId?: string;
  readonly onSelect?: () => void;
  readonly onOverlayChange?: (overlay: boolean) => void;
}) {
  return null;
}

export const ANDROID_WORKSPACE_RAIL_WIDTH = 72;

export function FloatingWorkspaceTabs(_props: {
  readonly fillWidth?: boolean;
  readonly onNewThread: () => void;
  readonly paneWidth?: number;
  readonly glassScopeId?: string;
  readonly onSelect?: () => void;
}) {
  return null;
}
