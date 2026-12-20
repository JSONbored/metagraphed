import { afterEach, describe, it, expect, vi } from "vitest";
import {
  isBlank,
  measureRenderedHeight,
  mountBlankScreenWatchdog,
  PRE_HYDRATION_RECOVERY_SCRIPT,
} from "./blank-screen-watchdog";

describe("measureRenderedHeight", () => {
  it("returns zeros when the root is null", () => {
    expect(measureRenderedHeight(null)).toEqual({
      visibleHeight: 0,
      childCount: 0,
      visuallyHidden: true,
    });
  });

  it("reads the bounding rect height and childElementCount", () => {
    const el = {
      getBoundingClientRect: () => ({ height: 120 }) as DOMRect,
      childElementCount: 3,
    } as unknown as Element;
    expect(measureRenderedHeight(el)).toEqual({
      visibleHeight: 120,
      childCount: 3,
      visuallyHidden: false,
    });
  });
});

describe("isBlank", () => {
  it("is true when height is under the threshold", () => {
    expect(isBlank({ visibleHeight: 10, childCount: 5, visuallyHidden: false })).toBe(true);
  });
  it("is true when there are zero children even if height is padding", () => {
    expect(isBlank({ visibleHeight: 500, childCount: 0, visuallyHidden: false })).toBe(true);
  });
  it("is false when height and children are both healthy", () => {
    expect(isBlank({ visibleHeight: 500, childCount: 3, visuallyHidden: false })).toBe(false);
  });
  it("is true when CSS hides an otherwise populated root", () => {
    expect(isBlank({ visibleHeight: 500, childCount: 3, visuallyHidden: true })).toBe(true);
  });
});

// Small smoke check that vi is wired — not exercising the mount fn directly
// because it schedules setTimeout side effects best covered by the Playwright
// script under tests/e2e (out of unit scope).
describe("watchdog module surface", () => {
  it("exports the pure helpers", () => {
    expect(typeof isBlank).toBe("function");
    expect(typeof measureRenderedHeight).toBe("function");
    expect(vi).toBeTruthy();
  });

  it("ships an independent pre-hydration recovery handshake", () => {
    expect(PRE_HYDRATION_RECOVERY_SCRIPT).toContain("__MG_HYDRATED__");
    expect(PRE_HYDRATION_RECOVERY_SCRIPT).toContain("unhandledrejection");
    expect(PRE_HYDRATION_RECOVERY_SCRIPT).toContain("location.reload()");
    expect(PRE_HYDRATION_RECOVERY_SCRIPT).not.toContain("document.body.innerHTML");
  });
});

describe("mountBlankScreenWatchdog", () => {
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    cleanup?.();
    cleanup = undefined;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function mountWatchdog() {
    vi.useFakeTimers();
    const stored = new Map<string, string>();
    class FakeHTMLElement {
      height = 0;
      childElementCount = 0;
      parentElement: FakeHTMLElement | null = null;
      getBoundingClientRect() {
        return { height: this.height } as DOMRect;
      }
    }
    const root = new FakeHTMLElement();
    const reload = vi.fn();
    vi.stubGlobal("HTMLElement", FakeHTMLElement);
    vi.stubGlobal("window", {
      getComputedStyle: () => ({
        display: "block",
        visibility: "visible",
        opacity: "1",
      }),
      location: { reload },
    });
    vi.stubGlobal("document", {
      visibilityState: "visible",
      querySelector: () => root,
      getElementById: () => root,
      body: root,
    });
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => {
        stored.set(key, value);
      },
      removeItem: (key: string) => {
        stored.delete(key);
      },
    });
    const onReport = vi.fn();
    cleanup = mountBlankScreenWatchdog({ onReport });
    return { root, onReport, reload };
  }

  it("does not report a first blank measurement that recovers before confirmation", () => {
    const { root, onReport, reload } = mountWatchdog();
    vi.advanceTimersByTime(1_500);
    expect(onReport).not.toHaveBeenCalled();
    root.height = 100;
    root.childElementCount = 1;
    vi.advanceTimersByTime(1_500);
    expect(onReport).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("reports and reloads only after a second measurement confirms blank", () => {
    const { onReport, reload } = mountWatchdog();
    vi.advanceTimersByTime(1_500);
    expect(onReport).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_500);
    expect(onReport).toHaveBeenCalledWith({
      visibleHeight: 0,
      childCount: 0,
      visuallyHidden: false,
    });
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
