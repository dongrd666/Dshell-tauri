import { useEffect } from "react";

/**
 * 全局弹窗无障碍：通过 MutationObserver 监听 .dialog-overlay 的挂载/卸载，
 * 自动完成 role="dialog" / aria-modal / aria-labelledby、初始聚焦、
 * Tab 焦点圈定（focus-trap）与关闭后焦点恢复。
 *
 * 设计取舍：项目内 25+ 处弹窗共用 .dialog-overlay 结构，逐个组件接入
 * 成本高且易遗漏；此处集中处理一次，新增弹窗零改动即获得无障碍能力。
 */

/** 可聚焦元素选择器（与浏览器 Tab 顺序一致） */
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

/** 取当前最顶层弹窗（文档顺序最后一个 overlay，即最后挂载者） */
function topDialog(): HTMLElement | null {
  const all = document.querySelectorAll<HTMLElement>(".dialog-overlay");
  return all.length ? (all[all.length - 1].querySelector<HTMLElement>(".dialog-content") ?? null) : null;
}

export function useDialogA11y() {
  useEffect(() => {
    // 打开中的弹窗 → 打开前聚焦元素（关闭后恢复）
    const openStack = new Map<HTMLElement, Element | null>();

    /** 为 dialog-content 补充 ARIA 语义 */
    const decorate = (dialog: HTMLElement) => {
      dialog.setAttribute("role", "dialog");
      dialog.setAttribute("aria-modal", "true");
      if (!dialog.hasAttribute("aria-label") && !dialog.hasAttribute("aria-labelledby")) {
        // 复用弹窗标题 h2 作为可访问名称
        const heading = dialog.querySelector<HTMLElement>("h2");
        if (heading) {
          if (!heading.id) heading.id = `dlg-h-${Math.random().toString(36).slice(2, 8)}`;
          dialog.setAttribute("aria-labelledby", heading.id);
        }
      }
    };

    /** 弹窗挂载：记录来源焦点并把焦点移入弹窗 */
    const onOpen = (dialog: HTMLElement) => {
      decorate(dialog);
      const prev = document.activeElement;
      if (prev instanceof HTMLElement && prev.closest(".dialog-overlay") === null) {
        openStack.set(dialog, prev);
      }
      // 焦点已在弹窗内（组件自行 autoFocus）则不抢占
      const active = document.activeElement;
      if (active instanceof HTMLElement && dialog.contains(active)) return;
      const first = dialog.querySelector<HTMLElement>(FOCUSABLE);
      if (first) first.focus();
      else {
        dialog.tabIndex = -1;
        dialog.focus();
      }
    };

    /** 弹窗卸载：恢复打开前的焦点 */
    const onClose = (dialog: HTMLElement) => {
      const prev = openStack.get(dialog);
      openStack.delete(dialog);
      if (prev instanceof HTMLElement && document.contains(prev) && !document.contains(dialog)) {
        prev.focus();
      }
    };

    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        m.removedNodes.forEach((n) => {
          if (!(n instanceof HTMLElement)) return;
          if (n.classList.contains("dialog-overlay")) {
            n.querySelectorAll(".dialog-content").forEach((d) => onClose(d as HTMLElement));
          } else if (n.classList.contains("dialog-content")) {
            onClose(n);
          }
        });
        m.addedNodes.forEach((n) => {
          if (!(n instanceof HTMLElement)) return;
          if (n.classList.contains("dialog-content") && !openStack.has(n)) {
            onOpen(n);
          } else {
            n.querySelectorAll(".dialog-content").forEach((d) => {
              if (!openStack.has(d as HTMLElement)) onOpen(d as HTMLElement);
            });
          }
        });
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });

    // Tab 焦点圈定：仅在顶层弹窗内循环
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const dialog = topDialog();
      if (!dialog) return;
      const focusables = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        // 排除不可见元素（display:none / opacity 不影响可聚焦性，但 offsetParent 为空说明隐藏）
        (el) => el.offsetParent !== null || el === document.activeElement
      );
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (!dialog.contains(active)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);

    return () => {
      observer.disconnect();
      document.removeEventListener("keydown", onKeyDown, true);
      openStack.clear();
    };
  }, []);
}

/**
 * 图标按钮可访问名称：项目中大量纯图标按钮（title-bar-btn / btn-icon /
 * tab-close 等）仅有 title 而无 aria-label，屏幕阅读器无法命名。
 * 全局把 title 同步为 aria-label（挂载扫描一次 + MutationObserver 增量），
 * 已有显式 aria-label 的元素不覆盖。
 */
export function useIconButtonLabels() {
  useEffect(() => {
    const sync = (root: ParentNode) => {
      // GlobalTooltip 会把 title 搬到 data-tip，两处都要认
      root.querySelectorAll<HTMLElement>("button[title], button[data-tip]").forEach((btn) => {
        if (btn.hasAttribute("aria-label")) return;
        const t = btn.getAttribute("data-tip") || btn.getAttribute("title");
        if (t) btn.setAttribute("aria-label", t);
      });
    };
    sync(document.body);
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        m.addedNodes.forEach((n) => {
          if (n instanceof HTMLElement) sync(n);
        });
        // title/data-tip 动态变化的按钮（如 SFTP 布局切换）需要属性级监听
        if (m.type === "attributes" && m.target instanceof HTMLElement) {
          const el = m.target;
          if (el.tagName === "BUTTON") {
            const t = el.getAttribute("data-tip") || el.getAttribute("title");
            if (t && !el.hasAttribute("aria-label")) el.setAttribute("aria-label", t);
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ["title", "data-tip"] });
    return () => observer.disconnect();
  }, []);
}
