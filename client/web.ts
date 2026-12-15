import { openExternalUrl } from "@getpaseo/plugin/client";
import { useEffect } from "react";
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

declare const document: HoverDocumentLike | undefined;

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
 * Web/Electron-only mouse hover & right-click context menu handlers for a row container <View>.
 * Returns empty props on iOS/Android so native platforms stay clean.
 */
export function webRowContainerProps(handlers: {
  readonly onHoverChange: (hovered: boolean, point: MenuAnchorPoint | null) => void;
  readonly onContextMenu: (anchor: MenuAnchorPoint | null) => void;
}): Record<string, unknown> {
  if (Platform.OS !== "web") return {};
  return {
    onMouseEnter: (event?: WebMouseEventLike) =>
      handlers.onHoverChange(true, extractMousePoint(event)),
    onMouseLeave: () => handlers.onHoverChange(false, null),
    onContextMenu: (event: WebMouseEventLike) => {
      event.preventDefault();
      event.stopPropagation();
      handlers.onContextMenu(extractMousePoint(event));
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
