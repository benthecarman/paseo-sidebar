export interface PointerPoint {
  readonly x: number;
  readonly y: number;
}

export interface HoverNodeLike {
  readonly parentElement?: HoverNodeLike | null;
  readonly parentNode?: HoverNodeLike | null;
}

export interface HoverTargetElement extends HoverNodeLike {
  addEventListener(type: string, listener: (event: unknown) => void, options?: unknown): void;
  removeEventListener(type: string, listener: (event: unknown) => void, options?: unknown): void;
  contains?(other: unknown): boolean;
}

export interface HoverWindowLike {
  readonly onpointermove?: unknown;
  addEventListener(type: string, listener: (event: unknown) => void, options?: unknown): void;
  removeEventListener(type: string, listener: (event: unknown) => void, options?: unknown): void;
  requestAnimationFrame?(callback: () => void): number;
  cancelAnimationFrame?(handle: number): void;
}

export interface HoverDocumentLike {
  elementFromPoint?(x: number, y: number): HoverNodeLike | null;
  readonly documentElement?: HoverTargetElement | null;
}

interface PointerEventLike {
  readonly clientX?: number;
  readonly clientY?: number;
  readonly pointerType?: string;
  readonly target?: HoverNodeLike | null;
  readonly relatedTarget?: unknown;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isHoverTargetElement(value: unknown): value is HoverTargetElement {
  return (
    isObject(value) &&
    typeof value.addEventListener === "function" &&
    typeof value.removeEventListener === "function"
  );
}

function isNodeInside(
  node: HoverNodeLike | null | undefined,
  container: HoverTargetElement | null,
): boolean {
  if (!node || !container) return false;
  if (typeof container.contains === "function") {
    return container.contains(node);
  }
  let current: HoverNodeLike | null | undefined = node;
  while (current) {
    if (current === container) return true;
    current = current.parentElement ?? current.parentNode ?? null;
  }
  return false;
}

export function findRowKeyFromNode(
  start: HoverNodeLike | null | undefined,
  rowNodes: WeakMap<object, string>,
  stopAt?: object | null,
): string | null {
  let current: HoverNodeLike | null | undefined = start;
  while (current) {
    const key = rowNodes.get(current);
    if (key !== undefined) return key;
    if (stopAt && current === stopAt) return null;
    current = current.parentElement ?? current.parentNode ?? null;
  }
  return null;
}

function extractClientPoint(event: PointerEventLike | null | undefined): PointerPoint | null {
  if (!event || typeof event !== "object") return null;
  const { clientX, clientY } = event;
  if (typeof clientX !== "number" || typeof clientY !== "number") return null;
  if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
  return { x: clientX, y: clientY };
}

/**
 * Tracks the hovered sidebar row across DOM layout shifts (e.g., settling a workspace so the
 * next row slides up under a stationary cursor) and scroll events on web/Electron.
 */
export class SidebarHoverTracker {
  private readonly rowNodes = new WeakMap<object, string>();
  private readonly onHoveredKeyChange: (key: string | null) => void;
  private container: HoverTargetElement | null = null;
  private win: HoverWindowLike | null = null;
  private doc: HoverDocumentLike | null = null;
  private pointer: PointerPoint | null = null;
  private pointerInsideSidebar = false;
  private hoveredKey: string | null = null;
  private pendingRaf: number | null = null;
  private pendingRafForce = false;

  constructor(onHoveredKeyChange: (key: string | null) => void) {
    this.onHoveredKeyChange = onHoveredKeyChange;
  }

  getHoveredKey(): string | null {
    return this.hoveredKey;
  }

  registerRowNode(key: string, node: unknown, mounted: boolean): void {
    if (!isObject(node)) return;
    if (mounted) {
      this.rowNodes.set(node, key);
    } else if (this.rowNodes.get(node) === key) {
      this.rowNodes.delete(node);
    }
  }

  handleRowHoverChange(key: string, hovered: boolean, point: PointerPoint | null): void {
    if (hovered) {
      this.pointerInsideSidebar = true;
      if (point) {
        this.pointer = point;
      }
      this.setHoveredKey(key);
    } else if (this.hoveredKey === key) {
      this.setHoveredKey(null);
    }
  }

  clearHover(): void {
    this.cancelScheduledSync();
    this.setHoveredKey(null);
  }

  attach(
    container: unknown,
    win: HoverWindowLike | null,
    doc: HoverDocumentLike | null,
  ): () => void {
    if (!isHoverTargetElement(container)) {
      return () => {};
    }

    this.container = container;
    this.win = win;
    this.doc = doc;

    const hasPointerEvents = win !== null && "onpointermove" in win;
    const moveEvent = hasPointerEvents ? "pointermove" : "mousemove";
    const downEvent = hasPointerEvents ? "pointerdown" : "mousedown";

    const onPointerMove = (rawEvent: unknown) => {
      const event = rawEvent as PointerEventLike | null | undefined;
      if (event?.pointerType === "touch") {
        this.resetPointerAndHover();
        return;
      }
      const point = extractClientPoint(event);
      if (point) {
        this.pointer = point;
      }
      const target = event?.target ?? null;
      const inside = isNodeInside(target, this.container);
      this.pointerInsideSidebar = inside;
      if (inside) {
        this.setHoveredKey(findRowKeyFromNode(target, this.rowNodes, this.container));
      } else {
        this.setHoveredKey(null);
      }
    };

    const onPointerDown = (rawEvent: unknown) => {
      const event = rawEvent as PointerEventLike | null | undefined;
      if (event?.pointerType === "touch") {
        this.resetPointerAndHover();
        return;
      }
      const point = extractClientPoint(event);
      if (point) {
        this.pointer = point;
      }
      this.pointerInsideSidebar = isNodeInside(event?.target ?? null, this.container);
    };

    const onWindowBlur = () => {
      this.resetPointerAndHover();
    };

    const onDocumentLeave = () => {
      this.resetPointerAndHover();
    };

    const onContainerLeave = (rawEvent: unknown) => {
      const event = rawEvent as PointerEventLike | null | undefined;
      this.pointerInsideSidebar = false;
      if (event?.relatedTarget == null) {
        this.pointer = null;
      }
      this.setHoveredKey(null);
    };

    const onContainerScroll = () => {
      if (this.pointer && this.pointerInsideSidebar) {
        this.scheduleSyncAtPointer();
      }
    };

    win?.addEventListener(moveEvent, onPointerMove, { capture: true, passive: true });
    win?.addEventListener(downEvent, onPointerDown, { capture: true, passive: true });
    win?.addEventListener("blur", onWindowBlur);

    const docEl = doc?.documentElement;
    if (isHoverTargetElement(docEl)) {
      docEl.addEventListener("mouseleave", onDocumentLeave);
    }

    container.addEventListener("mouseleave", onContainerLeave);
    container.addEventListener("scroll", onContainerScroll, { capture: true, passive: true });

    return () => {
      this.cancelScheduledSync();
      win?.removeEventListener(moveEvent, onPointerMove, { capture: true });
      win?.removeEventListener(downEvent, onPointerDown, { capture: true });
      win?.removeEventListener("blur", onWindowBlur);
      if (isHoverTargetElement(docEl)) {
        docEl.removeEventListener("mouseleave", onDocumentLeave);
      }
      container.removeEventListener("mouseleave", onContainerLeave);
      container.removeEventListener("scroll", onContainerScroll, { capture: true });
      if (this.container === container) {
        this.container = null;
        this.win = null;
        this.doc = null;
        this.pointerInsideSidebar = false;
      }
    };
  }

  syncAtPointer(options?: { readonly force?: boolean }): void {
    const force = options?.force ?? false;
    if (!this.pointer || !this.container || typeof this.doc?.elementFromPoint !== "function") {
      return;
    }
    if (!force && !this.pointerInsideSidebar && this.hoveredKey === null) {
      return;
    }

    const hit = this.doc.elementFromPoint(this.pointer.x, this.pointer.y);
    const inside = isNodeInside(hit, this.container);
    this.pointerInsideSidebar = inside;
    if (!inside) {
      this.setHoveredKey(null);
      return;
    }
    this.setHoveredKey(findRowKeyFromNode(hit, this.rowNodes, this.container));
  }

  scheduleSyncAtPointer(options?: { readonly force?: boolean }): void {
    const force = options?.force ?? false;
    if (force) {
      this.pendingRafForce = true;
    }
    if (this.pendingRaf !== null) return;
    if (typeof this.win?.requestAnimationFrame !== "function") {
      const shouldForce = this.pendingRafForce;
      this.pendingRafForce = false;
      this.syncAtPointer({ force: shouldForce });
      return;
    }
    this.pendingRaf = this.win.requestAnimationFrame(() => {
      const shouldForce = this.pendingRafForce;
      this.pendingRaf = null;
      this.pendingRafForce = false;
      this.syncAtPointer({ force: shouldForce });
    });
  }

  private cancelScheduledSync(): void {
    if (this.pendingRaf !== null) {
      this.win?.cancelAnimationFrame?.(this.pendingRaf);
      this.pendingRaf = null;
    }
    this.pendingRafForce = false;
  }

  private resetPointerAndHover(): void {
    this.cancelScheduledSync();
    this.pointer = null;
    this.pointerInsideSidebar = false;
    this.setHoveredKey(null);
  }

  private setHoveredKey(next: string | null): void {
    if (this.hoveredKey === next) return;
    this.hoveredKey = next;
    this.onHoveredKeyChange(next);
  }
}
