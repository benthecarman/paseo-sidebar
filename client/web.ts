import { Linking, Platform } from "react-native";

// This plugin typechecks without the DOM library. Declare only what this module uses.
declare const window: { open(url: string, target: string, features: string): unknown };

interface WebMouseEventLike {
  preventDefault(): void;
  stopPropagation(): void;
}

export async function openExternal(url: string): Promise<void> {
  if (Platform.OS === "web") {
    window.open(url, "_blank", "noopener,noreferrer");
    return;
  }
  await Linking.openURL(url);
}

/**
 * Web/Electron-only mouse hover & right-click context menu handlers for a row container <View>.
 * Returns empty props on iOS/Android so native platforms stay clean.
 */
export function webRowContainerProps(handlers: {
  readonly onHoverChange: (hovered: boolean) => void;
  readonly onContextMenu: () => void;
}): Record<string, unknown> {
  if (Platform.OS !== "web") return {};
  return {
    onMouseEnter: () => handlers.onHoverChange(true),
    onMouseLeave: () => handlers.onHoverChange(false),
    onContextMenu: (event: WebMouseEventLike) => {
      event.preventDefault();
      event.stopPropagation();
      handlers.onContextMenu();
    },
  };
}
