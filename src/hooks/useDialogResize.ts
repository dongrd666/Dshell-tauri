import { useCallback, useRef, useState } from "react";

type Edge = "n" | "s" | "e" | "w" | "nw" | "ne" | "sw" | "se";

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

const CURSOR_MAP: Record<Edge, string> = {
  n: "row-resize", s: "row-resize", e: "col-resize", w: "col-resize",
  nw: "nwse-resize", se: "nwse-resize", ne: "nesw-resize", sw: "nesw-resize",
};

export function useDialogResize(defaultW = 700, defaultH = 500, minW = 400, minH = 300) {
  const ref = useRef<HTMLDivElement>(null);
  const dragRef = useRef({ left: 0, top: 0, width: 0, height: 0, x: 0, y: 0 });

  // 默认尺寸按视口夹紧：小窗口下不至于创建出超出屏幕的弹框
  const clampDefault = useCallback(
    () => ({
      width: Math.min(defaultW, Math.max(minW, window.innerWidth - 40)),
      height: Math.min(defaultH, Math.max(minH, window.innerHeight - 40)),
    }),
    [defaultW, defaultH, minW, minH]
  );

  const [rect, setRect] = useState<Rect>(() => {
    const { width, height } = clampDefault();
    return {
      left: Math.max(0, (window.innerWidth - width) / 2),
      top: Math.max(0, (window.innerHeight - height) / 2),
      width,
      height,
    };
  });

  // 最大化状态：最大化时用 100vw/100vh 覆盖 rect，还原时恢复原位置尺寸
  const [maximized, setMaximized] = useState(false);
  const maximizedRef = useRef(false);
  maximizedRef.current = maximized;

  const toggleMaximize = useCallback(() => setMaximized((m) => !m), []);

  /** 直接设定最大化状态（组件在新建打开等场景需要强制还原） */
  const setMaximizedState = useCallback((value: boolean) => setMaximized(value), []);

  /** 回到默认尺寸并居中、退出最大化（同一弹框实例切换新内容时复用） */
  const reset = useCallback(() => {
    setMaximized(false);
    const { width, height } = clampDefault();
    setRect({
      left: Math.max(0, (window.innerWidth - width) / 2),
      top: Math.max(0, (window.innerHeight - height) / 2),
      width,
      height,
    });
  }, [clampDefault]);

  const startResize = useCallback((edge: Edge) => (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const el = ref.current;
    if (!el || maximizedRef.current) return;

    // Sync starting rect from current element position (in case CSS or other code moved it)
    const r = el.getBoundingClientRect();
    dragRef.current = { left: r.left, top: r.top, width: r.width, height: r.height, x: e.clientX, y: e.clientY };

    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - dragRef.current.x;
      const dy = ev.clientY - dragRef.current.y;
      let { left, top, width, height } = dragRef.current;

      if (edge.includes("e")) {
        width = Math.max(minW, width + dx);
      }
      if (edge.includes("w")) {
        const newW = Math.max(minW, width - dx);
        left += width - newW;
        width = newW;
      }
      if (edge.includes("s")) {
        height = Math.max(minH, height + dy);
      }
      if (edge.includes("n")) {
        const newH = Math.max(minH, height - dy);
        top += height - newH;
        height = newH;
      }

      setRect({ left, top, width, height });
    };

    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };

    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.body.style.cursor = CURSOR_MAP[edge];
    document.body.style.userSelect = "none";
  }, [minW, minH]);

  // --- Position drag (move dialog by dragging the title bar) ---
  const startMove = useCallback((e: React.MouseEvent) => {
    // 最大化状态下禁止拖动移动
    if (maximizedRef.current) return;
    // Only start move on left mouse button
    if (e.button !== 0) return;
    // Don't start move if clicking on a button or interactive element inside the header
    const target = e.target as HTMLElement;
    if (target.closest("button") || target.closest("select") || target.closest("input") || target.closest("a") || target.closest(".dialog-header-actions") || target.closest(".mac-dialog-buttons")) return;

    e.preventDefault();
    const el = ref.current;
    if (!el) return;

    const r = el.getBoundingClientRect();
    dragRef.current = { left: r.left, top: r.top, width: r.width, height: r.height, x: e.clientX, y: e.clientY };

    const onMove = (ev: MouseEvent) => {
      const dx = ev.clientX - dragRef.current.x;
      const dy = ev.clientY - dragRef.current.y;
      let { left, top, width, height } = dragRef.current;

      left += dx;
      top += dy;

      // Constrain within viewport (allow partial overflow for flexibility)
      left = Math.max(-width + 100, Math.min(window.innerWidth - 100, left));
      top = Math.max(0, Math.min(window.innerHeight - 40, top));

      setRect({ left, top, width, height });
    };

    const onUp = () => {
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };

    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.body.style.cursor = "move";
    document.body.style.userSelect = "none";
  }, []);

  const style: React.CSSProperties = maximized
    ? {
        position: "fixed",
        left: 0,
        top: 0,
        width: "100vw",
        height: "100vh",
      }
    : {
        position: "fixed",
        left: rect.left,
        top: rect.top,
        width: rect.width,
        height: rect.height,
      };

  return { ref, style, startResize, startMove, maximized, toggleMaximize, setMaximized: setMaximizedState, reset };
}
