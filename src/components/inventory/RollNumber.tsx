"use client";
import { useEffect, useRef, useState } from "react";

/**
 * A count that changed moves from what it was to what it is, instead of the text simply being swapped.
 * Used where a number changing is the news: a line's quantity moved because someone scanned it in the app,
 * or the "Lines shown" total after a search. 0.6 s on the portal's out-expo curve, only between two values;
 * under reduced motion it just shows the new number. Tabular figures so the width does not jitter.
 * Plain requestAnimationFrame: the inventory page loads no animation library for this.
 */
const outExpo = (t: number) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t));

export default function RollNumber({ value, from, className }: { value: number; from?: number; className?: string }) {
  const [shown, setShown] = useState(from ?? value);
  const prev = useRef(from ?? value);

  useEffect(() => {
    const a = prev.current;
    prev.current = value;
    const reduce = typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce || a === value) { setShown(value); return; }
    let raf = 0;
    const t0 = performance.now();
    const tick = (t: number) => {
      const p = Math.min(1, (t - t0) / 600);
      setShown(Math.round(a + (value - a) * outExpo(p)));
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value]);

  return <span className={`tabular-nums ${className || ""}`}>{shown.toLocaleString()}</span>;
}
