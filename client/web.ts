import { openExternalUrl } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { Platform } from "react-native";
import { isSafeHttpsUrl } from "../shared/safe-content";
import type { HoverDocumentLike, HoverWindowLike } from "./hover-tracker";

// This plugin typechecks without the DOM library. Declare only what this module uses.
declare const window: {
  readonly innerWidth: number;
  readonly innerHeight: number;
  readonly onpointermove?: unknown;
  addEventListener(type: string, listener: (event: WebKeyEventLike) => void, options?: unknown): void;
  removeEventListener(type: string, listener: (event: WebKeyEventLike) => void, options?: unknown): void;
  requestAnimationFrame?(callback: () => void): number;
  cancelAnimationFrame?(handle: number): void;
};

declare const document:
  | (HoverDocumentLike & {
      readonly hidden?: boolean;
      addEventListener?(type: string, listener: () => void): void;
      removeEventListener?(type: string, listener: () => void): void;
    })
  | undefined;

declare const navigator:
  | {
      readonly platform?: string;
    }
  | undefined;

interface WebMouseEventLike {
  readonly clientX?: number;
  readonly clientY?: number;
  readonly pageX?: number;
  readonly pageY?: number;
  preventDefault(): void;
  stopPropagation(): void;
}

interface WebKeyEventLike {
  readonly key?: string;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
}

export interface MenuAnchorPoint {
  readonly x: number;
  readonly y: number;
}

export async function openExternal(url: string): Promise<void> {
  const trimmed = url.trim();
  if (!isSafeHttpsUrl(trimmed)) return;
  await openExternalUrl(trimmed);
}

function extractMousePoint(event: WebMouseEventLike | null | undefined): MenuAnchorPoint | null {
  if (!event || typeof event !== "object") return null;
  const x = typeof event.clientX === "number" ? event.clientX : event.pageX;
  const y = typeof event.clientY === "number" ? event.clientY : event.pageY;
  return typeof x === "number" && typeof y === "number" ? { x, y } : null;
}

export function getWebHoverEnvironment(): {
  readonly win: HoverWindowLike | null;
  readonly doc: HoverDocumentLike | null;
} {
  if (Platform.OS !== "web") {
    return { win: null, doc: null };
  }
  return {
    win: typeof window !== "undefined" ? (window as unknown as HoverWindowLike) : null,
    doc: typeof document !== "undefined" ? document : null,
  };
}

/**
 * Web/Electron-only right-click context menu handler for a row container <View>.
 * Returns empty props on iOS/Android so native platforms stay clean.
 */
export function webRowContainerProps(
  onContextMenu: (anchor: MenuAnchorPoint | null) => void,
): Record<string, unknown> {
  if (Platform.OS !== "web") return {};
  return {
    onContextMenu: (event: WebMouseEventLike) => {
      event.preventDefault();
      event.stopPropagation();
      onContextMenu(extractMousePoint(event));
    },
  };
}

/**
 * Web/Electron-only hover handlers for floating context menu items.
 */
export function webHoverProps(onHoverChange: (hovered: boolean) => void): Record<string, unknown> {
  if (Platform.OS !== "web") return {};
  return {
    onMouseEnter: () => onHoverChange(true),
    onMouseLeave: () => onHoverChange(false),
  };
}

/**
 * Web/Electron-only backdrop context-menu handler so right-clicking outside an open menu
 * closes it instead of opening the browser's default context menu.
 */
export function webBackdropContextMenuProps(onDismiss: () => void): Record<string, unknown> {
  if (Platform.OS !== "web") return {};
  return {
    onContextMenu: (event: WebMouseEventLike) => {
      event.preventDefault();
      event.stopPropagation();
      onDismiss();
    },
  };
}

/**
 * Extract viewport pointer coordinates from a React Native Pressable press event on web.
 */
export function extractPressAnchor(event: unknown): MenuAnchorPoint | null {
  if (Platform.OS !== "web" || !event || typeof event !== "object") return null;
  const native = (event as { nativeEvent?: WebMouseEventLike }).nativeEvent;
  if (!native) return null;
  const x = typeof native.clientX === "number" ? native.clientX : native.pageX;
  const y = typeof native.clientY === "number" ? native.clientY : native.pageY;
  return typeof x === "number" && typeof y === "number" ? { x, y } : null;
}

/**
 * Clamp a floating menu's top-left corner inside the visible viewport.
 */
export function clampMenuPosition(
  anchor: MenuAnchorPoint,
  menuWidth: number,
  menuHeight: number,
): MenuAnchorPoint {
  if (Platform.OS !== "web") return anchor;
  const pad = 8;
  const vw = typeof window.innerWidth === "number" && window.innerWidth > 0 ? window.innerWidth : 1280;
  const vh = typeof window.innerHeight === "number" && window.innerHeight > 0 ? window.innerHeight : 800;
  const x = Math.max(pad, Math.min(anchor.x, vw - menuWidth - pad));
  const y = Math.max(pad, Math.min(anchor.y, vh - menuHeight - pad));
  return { x, y };
}

/**
 * Close an open floating context menu on Escape or viewport resize on web/Electron.
 */
export function useWebMenuDismiss(open: boolean, onClose: () => void): void {
  useEffect(() => {
    if (!open || Platform.OS !== "web") return;
    const onKeyDown = (event: WebKeyEventLike) => {
      if (event.key === "Escape") onClose();
    };
    const onResize = () => onClose();
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
    };
  }, [open, onClose]);
}

function isMacWebPlatform(): boolean {
  if (typeof navigator === "undefined" || typeof navigator.platform !== "string") return false;
  return /mac/i.test(navigator.platform);
}

/**
 * Pure key-event reducer for whether the sidebar 1-9 jump shortcut badges should be shown.
 * On Linux/Windows: holding Ctrl alone (optionally pressing 1-9). On macOS: holding Cmd alone.
 */
export function nextShortcutBadgesVisible(
  type: "keydown" | "keyup" | "blur",
  event: WebKeyEventLike | null,
  isMac: boolean,
): boolean {
  if (type === "blur" || !event) return false;
  const primaryKey = isMac ? "Meta" : "Control";
  const primaryHeld = isMac ? Boolean(event.metaKey) : Boolean(event.ctrlKey);
  const otherModifierHeld = isMac
    ? Boolean(event.ctrlKey || event.altKey || event.shiftKey)
    : Boolean(event.metaKey || event.altKey || event.shiftKey);

  if (type === "keyup") {
    if (event.key === primaryKey || !primaryHeld || otherModifierHeld) return false;
    return true;
  }

  if (!primaryHeld || otherModifierHeld) return false;
  const key = event.key ?? "";
  return key === primaryKey || /^[1-9]$/.test(key);
}

/**
 * Tracks whether the user is holding the workspace-jump modifier key (Ctrl on Linux/Windows,
 * Cmd on macOS) on web/Electron so Better Sidebar can show 1-9 badges on the first 9 rows.
 */
export function useShortcutBadgesVisible(enabled: boolean): boolean {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!enabled || Platform.OS !== "web" || typeof window === "undefined") {
      setVisible(false);
      return;
    }
    const isMac = isMacWebPlatform();
    const onKeyDown = (event: WebKeyEventLike) => {
      setVisible((prev) => {
        const next = nextShortcutBadgesVisible("keydown", event, isMac);
        return prev === next ? prev : next;
      });
    };
    const onKeyUp = (event: WebKeyEventLike) => {
      setVisible((prev) => {
        const next = nextShortcutBadgesVisible("keyup", event, isMac);
        return prev === next ? prev : next;
      });
    };
    const onBlur = () => setVisible(false);
    const onVisibilityChange = () => {
      if (document?.hidden) setVisible(false);
    };

    window.addEventListener("keydown", onKeyDown, { capture: true });
    window.addEventListener("keyup", onKeyUp, { capture: true });
    window.addEventListener("blur", onBlur);
    document?.addEventListener?.("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("keydown", onKeyDown, { capture: true });
      window.removeEventListener("keyup", onKeyUp, { capture: true });
      window.removeEventListener("blur", onBlur);
      document?.removeEventListener?.("visibilitychange", onVisibilityChange);
      setVisible(false);
    };
  }, [enabled]);

  return enabled && visible;
}
