"use client";
import { useEffect, useRef, useState } from "react";

/** Keep rescheduling when a quantized performance clock returns the same reading. */
export function useCountdown<T extends { remainingMs: number; expired: boolean }>(
  nowMs: number,
  evaluate: (time: number) => T,
) {
  const [clock, setClock] = useState({ base: nowMs, elapsed: 0, tick: 0, stalls: 0 });
  const elapsed = clock.base === nowMs ? clock.elapsed : 0;
  const stalls = clock.base === nowMs ? clock.stalls : 0;
  const state = evaluate(nowMs + elapsed);
  const anchor = useRef(0);
  useEffect(() => {
    anchor.current = performance.now();
    setClock((prev) =>
      prev.base === nowMs && prev.elapsed === 0
        ? prev
        : { base: nowMs, elapsed: 0, tick: prev.tick + 1, stalls: 0 },
    );
  }, [nowMs]);
  useEffect(() => {
    if (state.expired) return;
    const baseDelay = state.remainingMs % 1000 || 1000;
    const delay = stalls >= 2 ? Math.min(100, Math.max(baseDelay, 16 * stalls)) : baseDelay;
    const id = setTimeout(() => {
      const measured = Math.floor(performance.now() - anchor.current);
      setClock((prev) => {
        const prevElapsed = prev.base === nowMs ? prev.elapsed : 0;
        const nextElapsed = Math.max(prevElapsed, measured);
        return {
          base: nowMs,
          elapsed: nextElapsed,
          tick: prev.tick + 1,
          stalls: nextElapsed === prevElapsed ? prev.stalls + 1 : 0,
        };
      });
    }, delay);
    return () => clearTimeout(id);
  }, [nowMs, state.expired, state.remainingMs, clock.tick, stalls]);
  return state;
}
