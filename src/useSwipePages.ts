import { useEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

/** Without a wheel event for this long, the fingers are considered lifted. */
const IDLE = 120;
const SLIDE = 240;
/** Share of the width past which letting go turns the page. */
const TURN = 0.35;

interface Options {
  /** Where the gesture is listened to, and what slides under it. */
  area: RefObject<HTMLElement | null>;
  track: RefObject<HTMLElement | null>;
  prev?: string;
  next?: string;
  disabled?: boolean;
  onPage: (id: string) => void;
}

/**
 * Horizontal swipes (trackpad or Magic Mouse) that slide from one page to its neighbours.
 * The browser only sends wheel events, with no word on when the fingers lift and the momentum
 * takes over: the end of a swipe is read from the deltas slowing down or stopping.
 * `swiping` asks for the neighbours to be rendered; `toward` is the page it is landing on.
 */
export function useSwipePages(options: Options): { swiping: boolean; toward?: string } {
  const [swiping, setSwiping] = useState(false);
  const [toward, setToward] = useState<string>();
  const latest = useRef(options);
  latest.current = options;

  useEffect(() => {
    const area = options.area.current;
    if (!area) return;
    let state: "idle" | "deciding" | "vertical" | "horizontal" | "settling" | "coasting" = "idle";
    let x = 0;
    let y = 0;
    let last = 0;
    // The speed of the swipe: its highest, and its lowest since then.
    let peak = 0;
    let low = 0;
    let again = false;
    let lift = 0;
    let landing = 0;

    const width = () => latest.current.track.current?.clientWidth || 1;
    const target = () => (x > 0 ? latest.current.next : x < 0 ? latest.current.prev : undefined);
    const place = (px: number, animate = false) => {
      const el = latest.current.track.current;
      if (!el) return;
      el.style.transition = animate ? `transform ${SLIDE}ms cubic-bezier(.2,.8,.2,1)` : "";
      el.style.transform = px || animate ? `translate3d(${px}px,0,0)` : "";
    };

    const settle = () => {
      clearTimeout(lift);
      const id = Math.abs(x) > width() * TURN ? target() : undefined;
      state = "settling";
      again = false;
      setToward(id);
      place(id ? -Math.sign(x) * width() : 0, true);
      landing = window.setTimeout(() => {
        // The new page takes the place of the old one in the same frame as the track goes back to 0.
        flushSync(() => {
          if (id) latest.current.onPage(id);
          setSwiping(false);
          setToward(undefined);
        });
        place(0);
        state = again ? "idle" : "coasting";
      }, matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : SLIDE);
    };

    const onWheel = (e: WheelEvent) => {
      const o = latest.current;
      // A pinch, a menu or a dialog opened from the sidebar, a session being dragged.
      if (e.ctrlKey || (o.disabled && state !== "settling") || (!o.prev && !o.next)) return;
      if ((e.target as Element).closest?.(".menu, .newspace, .overlay, [role=dialog]")) return;
      const unit = e.deltaMode === 1 ? 16 : 1;
      const dx = e.deltaX * unit;
      const dy = e.deltaY * unit;
      const speed = Math.abs(dx);
      const gap = e.timeStamp - last > IDLE;
      // Momentum only slows down: picking up speed again means another swipe.
      const another = gap || (low < peak * 0.5 && speed > low * 2 + 8);
      last = e.timeStamp;
      if (another || speed > peak) peak = low = speed;
      else low = Math.min(low, speed);

      if (state === "settling") {
        e.preventDefault();
        again ||= another;
        return;
      }
      if (state === "coasting" && !another && Math.abs(dy) <= speed * 2) return e.preventDefault();
      if (state === "coasting" || state === "idle" || (gap && state !== "horizontal")) {
        state = "deciding";
        x = y = 0;
      }
      if (state === "vertical") return;

      x += dx;
      y += dy;
      if (state === "deciding") {
        if (Math.abs(x) > Math.abs(y)) e.preventDefault();
        if (Math.abs(x) + Math.abs(y) < 6) return;
        state = Math.abs(x) > Math.abs(y) * 1.2 ? "horizontal" : "vertical";
        if (state === "vertical") return;
        setSwiping(true);
      }

      e.preventDefault();
      const w = width();
      x = Math.max(-w, Math.min(w, x));
      // Past the first or last project, the track only gives a little.
      place(target() ? -x : -x * 0.2);
      clearTimeout(lift);
      const thrown = peak >= 20 && low < peak * 0.5 && Math.abs(x) > w * TURN;
      if (Math.abs(x) >= w || thrown) settle();
      else lift = window.setTimeout(settle, IDLE);
    };

    area.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      area.removeEventListener("wheel", onWheel);
      clearTimeout(lift);
      clearTimeout(landing);
    };
  }, [options.area]);

  return { swiping, toward };
}
