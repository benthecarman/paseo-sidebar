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

function isHoverTargetElement(value: unknown): value is HoverTargetElement {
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
  for (let cur: HoverNodeLike | null | undefined = node; cur; cur = cur.parentElement ?? cur.parentNode) {
    if (cur === container) return true;
  }
  return false;
}

function findRowKeyFromNode(
  start: HoverNodeLike | null | undefined,
  rowNodes: WeakMap<object, string>,
  stopAt: object | null,
): string | null {
  for (let cur: HoverNodeLike | null | undefined = start; cur; cur = cur.parentElement ?? cur.parentNode) {
    const key = rowNodes.get(cur);
    if (key !== undefined) return key;
    if (stopAt && cur === stopAt) return null;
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
 * Tracks the hovered sidebar row across DOM layout shifts (e.g. settling a workspace so the
 * next row slides under a stationary cursor), scrolls, and modal transitions on web/Electron.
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
  private paused = false;
  private pendingRaf: number | null = null;
  private pendingRafForce = false;

  constructor(onHoveredKeyChange: (key: string | null) => void) {
    this.onHoveredKeyChange = onHoveredKeyChange;
  }

  getHoveredKey(): string | null {
    return this.hoveredKey;
  }

  registerRowNode(key: string, node: unknown): void {
    if (isObject(node)) {
      this.rowNodes.set(node, key);
    }
  }

  clearHover(): void {
    this.cancelScheduledSync();
    this.setHoveredKey(null);
  }

  syncAfterLayout(paused: boolean): void {
    if (paused) {
      this.paused = true;
      this.clearHover();
      return;
    }
    const wasPaused = this.paused;
    this.paused = false;
    this.syncAtPointer({ force: wasPaused });
    if (wasPaused && !this.pointerInsideSidebar) {
      this.scheduleSyncAtPointer({ force: true });
    }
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

    const onPointer = (rawEvent: unknown) => {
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
      if (this.paused || !inside) {
        this.setHoveredKey(null);
      } else {
        this.setHoveredKey(findRowKeyFromNode(target, this.rowNodes, this.container));
      }
    };

    const onReset = () => this.resetPointerAndHover();

    const onContainerLeave = (rawEvent: unknown) => {
      const event = rawEvent as PointerEventLike | null | undefined;
      this.pointerInsideSidebar = false;
      if (event?.relatedTarget == null) {
        this.pointer = null;
      }
      this.setHoveredKey(null);
    };

    const onContainerScroll = () => {
      if (!this.paused && this.pointer && this.pointerInsideSidebar) {
        this.scheduleSyncAtPointer();
      }
    };

    win?.addEventListener(moveEvent, onPointer, { capture: true, passive: true });
    win?.addEventListener(downEvent, onPointer, { capture: true, passive: true });
    win?.addEventListener("blur", onReset);

    const docEl = doc?.documentElement;
    if (isHoverTargetElement(docEl)) {
      docEl.addEventListener("mouseleave", onReset);
    }

    container.addEventListener("mouseleave", onContainerLeave);
    container.addEventListener("scroll", onContainerScroll, { capture: true, passive: true });

    return () => {
      this.cancelScheduledSync();
      win?.removeEventListener(moveEvent, onPointer, { capture: true });
      win?.removeEventListener(downEvent, onPointer, { capture: true });
      win?.removeEventListener("blur", onReset);
      if (isHoverTargetElement(docEl)) {
        docEl.removeEventListener("mouseleave", onReset);
      }
      container.removeEventListener("mouseleave", onContainerLeave);
      container.removeEventListener("scroll", onContainerScroll, { capture: true });
      if (this.container === container) {
        this.container = null;
        this.win = null;
        this.doc = null;
        this.pointer = null;
        this.pointerInsideSidebar = false;
      }
    };
  }

  syncAtPointer(options?: { readonly force?: boolean }): void {
    const force = options?.force ?? false;
    if (
      this.paused ||
      !this.pointer ||
      !this.container ||
      typeof this.doc?.elementFromPoint !== "function"
    ) {
      return;
    }
    if (!force && !this.pointerInsideSidebar && this.hoveredKey === null) {
      return;
    }

    const hit = this.doc.elementFromPoint(this.pointer.x, this.pointer.y);
    const inside = isNodeInside(hit, this.container);
    this.pointerInsideSidebar = inside;
    this.setHoveredKey(inside ? findRowKeyFromNode(hit, this.rowNodes, this.container) : null);
  }

  private scheduleSyncAtPointer(options?: { readonly force?: boolean }): void {
    if (options?.force) {
      this.pendingRafForce = true;
    }
    if (this.pendingRaf !== null) return;
    if (typeof this.win?.requestAnimationFrame !== "function") {
      const force = this.pendingRafForce;
      this.pendingRafForce = false;
      this.syncAtPointer({ force });
      return;
    }
    this.pendingRaf = this.win.requestAnimationFrame(() => {
      const force = this.pendingRafForce;
      this.pendingRaf = null;
      this.pendingRafForce = false;
      this.syncAtPointer({ force });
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
