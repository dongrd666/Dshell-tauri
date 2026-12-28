import { useEffect, useRef, useState } from "react";

/**
 * 数值补间：目标值变化时用 rAF 在 duration 内缓动过渡（ease-out），
 * 避免资源监控等 1s 刷新场景下数字生硬跳变。
 *
 * 遵循系统"减弱动态效果"偏好：prefers-reduced-motion 时直接跳到目标值。
 *
 * @param target   目标数值（如 CPU%）
 * @param duration 补间时长 ms，默认 600
 * @returns 当前应展示的补间数值
 */
export function useAnimatedNumber(target: number, duration = 600): number {
  const [display, setDisplay] = useState(target);
  const displayRef = useRef(target);
  const rafRef = useRef<number | null>(null);

  useEffect(() => {
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const from = displayRef.current;
    if (reduced || duration <= 0 || from === target) {
      displayRef.current = target;
      setDisplay(target);
      return;
    }
    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      const v = from + (target - from) * eased;
      displayRef.current = v;
      setDisplay(v);
      if (t < 1) rafRef.current = requestAnimationFrame(step);
    };
    rafRef.current = requestAnimationFrame(step);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, [target, duration]);

  return display;
}
