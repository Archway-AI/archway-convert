"use client";
import { useEffect, useRef, useState } from "react";

/** Keep rescheduling when a quantized performance clock returns the same reading. */
export function useCountdown<T extends { remainingMs: number; expired: boolean }>(
  nowMs: number,
  evaluate: (time: number) => T,
) {
  const [clock, setClock] = useState({ base: nowMs, elapsed: 0, tick: 0 });
  const elapsed = clock.base === nowMs ? clock.elapsed : 0;
  const state = evaluate(nowMs + elapsed);
  const anchor = useRef(0);
  useEffect(() => {
    anchor.current = performance.now();
    setClock((prev) =>
      prev.base === nowMs && prev.elapsed === 0
        ? prev
        : { base: nowMs, elapsed: 0, tick: prev.tick + 1 },
    );
  }, [nowMs]);
  useEffect(() => {
    if (state.expired) return;
    const delay = state.remainingMs % 1000 || 1000;
    const id = setTimeout(() => {
      const measured = Math.floor(performance.now() - anchor.current);
      setClock((prev) => ({
        base: nowMs,
        elapsed: Math.max(prev.base === nowMs ? prev.elapsed : 0, measured),
        tick: prev.tick + 1,
      }));
    }, delay);
    return () => clearTimeout(id);
  }, [nowMs, state.expired, state.remainingMs, clock.tick]);
  return state;
}
