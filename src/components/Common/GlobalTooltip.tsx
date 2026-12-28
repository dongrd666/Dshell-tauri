import { useEffect, useLayoutEffect, useRef, useState } from "react";
import "./global-tooltip.css";

/**
 * 全局自定义 tooltip：从根上关闭所有原生 title 提示。
 * - 单向搬运：MutationObserver（全树 title 属性变化 + 新增子树）+ 首次全量扫描，
 *   把 DOM 中任何 title 即时搬到 data-tip 并移除，原生提示全程没有触发源；
 *   React 动态改 title 会被再次搬运，悬停中则收起旧气泡等待新一次悬停
 * - 鼠标右下角定位，视口边缘自动翻转，300ms 延迟显示
 * - 深浅主题自动适配，支持 \n 换行
 */
export default function GlobalTooltip() {
  const [tip, setTip] = useState<{ text: string; x: number; y: number } | null>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const showTimer = useRef<number | undefined>(undefined);
  // 当前正在提示的目标元素（用于 mouseout 判断）
  const curEl = useRef<HTMLElement | null>(null);
  // 触发时刻的鼠标位置（显示期间固定不跟随）
  const lastMouse = useRef({ x: 0, y: 0 });

  useEffect(() => {
    const clearTimer = () => {
      if (showTimer.current !== undefined) {
        clearTimeout(showTimer.current);
        showTimer.current = undefined;
      }
    };

    const hide = () => {
      clearTimer();
      curEl.current = null;
      setTip(null);
    };

    /** title → data-tip 单向搬运；移除 title 后原生提示失去触发源 */
    const convert = (el: HTMLElement) => {
      const text = el.getAttribute("title");
      if (text === null) return;
      el.removeAttribute("title");
      if (text.trim()) el.dataset.tip = text;
      else delete el.dataset.tip;
      // 正悬停在该元素上时 title 被改写：旧气泡文案已失效，收起等下一次悬停
      if (curEl.current === el) hide();
    };

    const scan = (root: Element | Document) => {
      if (root instanceof HTMLElement && root.hasAttribute("title")) convert(root);
      root.querySelectorAll<HTMLElement>("[title]").forEach(convert);
    };
    scan(document);

    const mo = new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === "attributes") {
          convert(r.target as HTMLElement);
        } else {
          r.addedNodes.forEach((n) => {
            if (n instanceof Element) scan(n);
          });
        }
      }
    });
    mo.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["title"],
    });

    const onOver = (e: MouseEvent) => {
      const t = e.target;
      if (!(t instanceof Element)) return;
      lastMouse.current = { x: e.clientX, y: e.clientY };
      const el = t.closest("[data-tip]") as HTMLElement | null;
      const text = el?.dataset.tip ?? "";
      if (!el || !text.trim()) return;
      // 同一元素内部移动（子元素间切换）不重置
      if (curEl.current === el) return;
      hide();
      curEl.current = el;
      showTimer.current = window.setTimeout(() => {
        setTip({ text, x: lastMouse.current.x, y: lastMouse.current.y });
      }, 300);
    };

    const onOut = (e: MouseEvent) => {
      const el = curEl.current;
      if (!el) return;
      const related = e.relatedTarget;
      if (!(related instanceof Node) || !el.contains(related)) hide();
    };

    const onMouseMove = (e: MouseEvent) => {
      lastMouse.current = { x: e.clientX, y: e.clientY };
    };

    // 滚动/按下/窗口失焦时立即隐藏（定位已失效或即将触发操作）
    const onScroll = () => {
      if (curEl.current) hide();
    };

    document.addEventListener("mouseover", onOver, true);
    document.addEventListener("mouseout", onOut, true);
    document.addEventListener("mousemove", onMouseMove, true);
    document.addEventListener("mousedown", hide, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", hide);
    window.addEventListener("blur", hide);

    return () => {
      mo.disconnect();
      document.removeEventListener("mouseover", onOver, true);
      document.removeEventListener("mouseout", onOut, true);
      document.removeEventListener("mousemove", onMouseMove, true);
      document.removeEventListener("mousedown", hide, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", hide);
      window.removeEventListener("blur", hide);
      clearTimer();
    };
  }, []);

  // 显示后按实际尺寸修正位置：优先鼠标右下方，越界则翻转到左上方
  useLayoutEffect(() => {
    if (!tip || !bubbleRef.current) return;
    const r = bubbleRef.current.getBoundingClientRect();
    const PAD = 8;
    let x = tip.x + 12;
    if (x + r.width > window.innerWidth - PAD) x = Math.max(PAD, tip.x - r.width - 12);
    let y = tip.y + 18;
    if (y + r.height > window.innerHeight - PAD) y = Math.max(PAD, tip.y - r.height - 12);
    bubbleRef.current.style.transform = `translate(${x}px, ${y}px)`;
  }, [tip]);

  if (!tip) return null;
  return (
    <div ref={bubbleRef} className="global-tooltip">
      {tip.text}
    </div>
  );
}
