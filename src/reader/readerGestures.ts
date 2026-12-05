import type { PageTurnDirection } from "../types.ts";

export type EffectiveDirection = "vertical-rl" | "horizontal-tb";
export type PageTurnAxis = "rtl" | "ltr";
export type VisualSide = "left" | "right";

export interface PointerGesturePoint {
  x: number;
  y: number;
  time: number;
  pointerType: string;
}

export interface StageBounds {
  left: number;
  width: number;
}

export interface GestureConfig {
  swipeMinPx?: number;
  swipeAxisRatio?: number;
  swipeMaxMs?: number;
  tapMaxMovePx?: number;
  tapMaxMs?: number;
  edgeTapFraction?: number;
}

const DEFAULT_CONFIG: Required<GestureConfig> = {
  swipeMinPx: 40,
  swipeAxisRatio: 1.25,
  swipeMaxMs: 800,
  tapMaxMovePx: 10,
  tapMaxMs: 350,
  edgeTapFraction: 0.28,
};

/**
 * Resolves effective page-turn direction ("rtl" vs "ltr") from explicit user preference
 * and current writing mode. Allows RTL/LTR override independently of vertical/horizontal text.
 */
export function resolvePageTurnAxis(
  pref: PageTurnDirection | null | undefined,
  writingMode: EffectiveDirection,
): PageTurnAxis {
  if (pref === "rtl" || pref === "ltr") return pref;
  return writingMode === "vertical-rl" ? "rtl" : "ltr";
}

function toAxis(direction: EffectiveDirection | PageTurnAxis): PageTurnAxis {
  if (direction === "rtl" || direction === "ltr") return direction;
  return direction === "vertical-rl" ? "rtl" : "ltr";
}

/**
 * Returns the visual edge ("left" for RTL, "right" for LTR)
 * and glyph for advancing to the next page.
 */
export function resolveNextPageIndicator(direction: EffectiveDirection | PageTurnAxis): {
  side: VisualSide;
  glyph: "‹" | "›";
  ariaLabel: string;
} {
  if (toAxis(direction) === "rtl") {
    return { side: "left", glyph: "‹", ariaLabel: "下一頁（向左翻頁）" };
  }
  return { side: "right", glyph: "›", ariaLabel: "下一頁（向右翻頁）" };
}

/**
 * Maps a visual side ("left" or "right") to logical page turn direction (+1 next, -1 prev).
 */
export function visualSideToDelta(side: VisualSide, direction: EffectiveDirection | PageTurnAxis): 1 | -1 {
  const rtl = toAxis(direction) === "rtl";
  if (side === "left") {
    return rtl ? 1 : -1;
  }
  return rtl ? -1 : 1;
}

/**
 * Classifies a completed pointer interaction into a visual-side page turn ("left" | "right") or null.
 *
 * - Touch / pen horizontal swipe:
 *   - Swipe right (dx > 0, dragging left page into view) -> "left" (RTL next, LTR prev)
 *   - Swipe left (dx < 0, dragging right page into view) -> "right" (LTR next, RTL prev)
 * - Touch / pen / mouse tap on the outer left or right edge zones (when no text is selected):
 *   - Left zone -> "left"
 *   - Right zone -> "right"
 *   - Center zone -> null
 * - Mouse drag is intentionally NOT treated as a swipe so desktop text selection keeps working.
 */
export function classifyPointerGesture(
  start: PointerGesturePoint,
  end: PointerGesturePoint,
  bounds: StageBounds,
  hasTextSelection: boolean,
  config: GestureConfig = {},
): VisualSide | null {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  const dt = Math.max(0, end.time - start.time);

  const isTouchOrPen = start.pointerType === "touch" || start.pointerType === "pen";
  if (hasTextSelection) return null;
  if (isTouchOrPen && absX >= cfg.swipeMinPx && absX >= absY * cfg.swipeAxisRatio && dt <= cfg.swipeMaxMs) {
    return dx > 0 ? "left" : "right";
  }

  if (absX <= cfg.tapMaxMovePx && absY <= cfg.tapMaxMovePx && dt <= cfg.tapMaxMs && bounds.width > 0) {
    const relX = (end.x - bounds.left) / bounds.width;
    if (relX >= 0 && relX < cfg.edgeTapFraction) return "left";
    if (relX > 1 - cfg.edgeTapFraction && relX <= 1) return "right";
  }

  return null;
}

const WHEEL_LINE_PX = 40;
const WHEEL_PAGE_PX = 400;

function normalizeWheelDelta(delta: number, deltaMode: number): number {
  if (deltaMode === 1) return delta * WHEEL_LINE_PX;
  if (deltaMode === 2) return delta * WHEEL_PAGE_PX;
  return delta;
}

/**
 * Accumulates trackpad / mouse-wheel deltas and emits discrete page turns with cooldown
 * and stream latching so a single two-finger trackpad flick (including long momentum tail)
 * or line/page-mode wheel notch turns exactly one page.
 */
export function createWheelTurnController(options: {
  threshold?: number;
  cooldownMs?: number;
  resetIdleMs?: number;
} = {}) {
  const threshold = options.threshold ?? 48;
  const cooldownMs = options.cooldownMs ?? 280;
  const resetIdleMs = options.resetIdleMs ?? 180;

  let accumX = 0;
  let accumY = 0;
  let lastEventTime = -Infinity;
  let cooldownUntil = -Infinity;
  let latchedUntilIdle = false;

  return {
    reset() {
      accumX = 0;
      accumY = 0;
      lastEventTime = -Infinity;
      cooldownUntil = -Infinity;
      latchedUntilIdle = false;
    },
    consume(
      rawDeltaX: number,
      rawDeltaY: number,
      now: number,
      direction: EffectiveDirection | PageTurnAxis,
      deltaMode = 0,
    ): 1 | -1 | null {
      const idleGap = now - lastEventTime > resetIdleMs;
      if (idleGap) {
        accumX = 0;
        accumY = 0;
        latchedUntilIdle = false;
      }
      lastEventTime = now;

      if (latchedUntilIdle || now < cooldownUntil) {
        return null;
      }

      const deltaX = normalizeWheelDelta(rawDeltaX, deltaMode);
      const deltaY = normalizeWheelDelta(rawDeltaY, deltaMode);
      const absX = Math.abs(deltaX);
      const absY = Math.abs(deltaY);
      if (absX > absY) {
        accumX += deltaX;
        accumY = 0;
        if (Math.abs(accumX) >= threshold) {
          const side: VisualSide = accumX > 0 ? "right" : "left";
          accumX = 0;
          cooldownUntil = now + cooldownMs;
          latchedUntilIdle = true;
          return visualSideToDelta(side, direction);
        }
      } else if (absY > 0) {
        accumY += deltaY;
        accumX = 0;
        if (Math.abs(accumY) >= threshold) {
          const delta: 1 | -1 = accumY > 0 ? 1 : -1;
          accumY = 0;
          cooldownUntil = now + cooldownMs;
          latchedUntilIdle = true;
          return delta;
        }
      }
      return null;
    },
  };
}
