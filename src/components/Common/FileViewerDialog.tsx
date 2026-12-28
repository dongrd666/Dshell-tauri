import { useState, useRef, useEffect, useCallback } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import type { EditorView } from "@codemirror/view";
import { openSearchPanel } from "@codemirror/search";
import { useAppStore } from "../../store/appStore";
import { useDialogResize } from "../../hooks/useDialogResize";
import MacDialogButtons from "./MacDialogButtons";
import ConfirmDialog from "./ConfirmDialog";
import { Icon } from "./icons";
import { TextFileEditor, detectLanguage, detectTabSize } from "./TextFileEditor";

export default function FileViewerDialog() {
  const storeTextDialog = useAppStore((s) => s.sftpTextDialog);
  const setSftpTextDialog = useAppStore((s) => s.setSftpTextDialog);
  const requestTerminalFocus = useAppStore((s) => s.requestTerminalFocus);
  // 图片预览（sftp_file_preview 事件驱动）
  const storeImageDialog = useAppStore((s) => s.sftpImageDialog);
  const setSftpImageDialog = useAppStore((s) => s.setSftpImageDialog);
  const [imageDialog, setImageDialog] = useState<{ path: string; dataUrl: string } | null>(null);
  // —— 图片查看：缩放 / 平移 / 旋转 / 翻转 ——
  // fit=true 时按适应窗口缩放比显示；否则使用 scale（相对图片原始像素）
  const imgBodyRef = useRef<HTMLDivElement>(null);
  const [imgNatural, setImgNatural] = useState<{ w: number; h: number } | null>(null);
  const [imgView, setImgView] = useState({ fit: true, scale: 1, x: 0, y: 0, rot: 0, flipH: false, flipV: false });
  const imgDragRef = useRef<{ sx: number; sy: number; bx: number; by: number; moved: boolean } | null>(null);
  const imgDragMovedRef = useRef(false);
  const fitScaleRef = useRef(1);
  const [fitTick, setFitTick] = useState(0);
  // 图片预览弹框的尺寸/位置/最大化。
  // 注意：useDialogResize 必须在组件顶层无条件调用，不能放进 imageDialog 的渲染分支里。
  const {
    ref: imgDialogRef,
    style: imgDialogSize,
    startResize: startImgResize,
    startMove: startImgMove,
    maximized: imgMaximized,
    toggleMaximize: toggleImgMaximize,
    setMaximized: setImgMaximized,
  } = useDialogResize(860, 640, 360, 260);

  useEffect(() => {
    if (storeImageDialog) {
      setImageDialog(storeImageDialog);
      setSftpImageDialog(null);
      // 新图片打开时重置查看状态
      setImgNatural(null);
      setImgView({ fit: true, scale: 1, x: 0, y: 0, rot: 0, flipH: false, flipV: false });
      setImgMaximized(false);
    }
  }, [storeImageDialog, setSftpImageDialog, setImgMaximized]);

  // 窗口尺寸变化时触发重算适应窗口缩放比
  useEffect(() => {
    if (!imageDialog) return;
    const onResize = () => setFitTick((t) => t + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [imageDialog]);

  // 弹框自身被拖拽改尺寸/最大化时，同样需要重算"适应窗口"的缩放比
  useEffect(() => {
    if (!imageDialog) return;
    setFitTick((t) => t + 1);
  }, [imageDialog, imgDialogSize.width, imgDialogSize.height]);

  // 适应窗口缩放比：旋转 90°/270° 时按宽高互换做 contain 适配（fitTick 仅用于触发重渲染）
  let imgFitScale = 1;
  if (imgNatural && imageDialog && imgBodyRef.current) {
    const rect = imgBodyRef.current.getBoundingClientRect();
    const swap = Math.abs(imgView.rot) % 180 !== 0;
    const w = swap ? imgNatural.h : imgNatural.w;
    const h = swap ? imgNatural.w : imgNatural.h;
    if (rect.width > 0 && rect.height > 0 && w > 0 && h > 0) {
      imgFitScale = Math.min(rect.width / w, rect.height / h);
    }
  }
  fitScaleRef.current = imgFitScale;
  void fitTick;
  const imgScale = imgView.fit ? imgFitScale : imgView.scale;

  // 滚轮缩放：以光标为不动点（需 native 非 passive 监听才能阻止默认滚动）
  useEffect(() => {
    if (!imageDialog) return;
    const body = imgBodyRef.current;
    if (!body) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.2 : 1 / 1.2;
      setImgView((v) => {
        const cur = v.fit ? fitScaleRef.current : v.scale;
        const next = Math.min(16, Math.max(0.05, cur * factor));
        const rect = body.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const k = next / cur;
        // 保持光标下的图像点不动：offset' = P − C − (P − C − offset)·k
        return {
          ...v,
          fit: false,
          scale: next,
          x: e.clientX - cx - (e.clientX - cx - v.x) * k,
          y: e.clientY - cy - (e.clientY - cy - v.y) * k,
        };
      });
    };
    body.addEventListener("wheel", onWheel, { passive: false });
    return () => body.removeEventListener("wheel", onWheel);
  }, [imageDialog]);

  // 按住拖动平移（位移超过 3px 视为拖动，抑制其后的 click 事件）
  const onImgBodyMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    imgDragRef.current = { sx: e.clientX, sy: e.clientY, bx: imgView.x, by: imgView.y, moved: false };
  };
  useEffect(() => {
    if (!imageDialog) return;
    const onMove = (e: MouseEvent) => {
      const d = imgDragRef.current;
      if (!d) return;
      const dx = e.clientX - d.sx;
      const dy = e.clientY - d.sy;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) d.moved = true;
      setImgView((v) => ({ ...v, x: d.bx + dx, y: d.by + dy }));
    };
    const onUp = () => {
      imgDragMovedRef.current = imgDragRef.current?.moved ?? false;
      imgDragRef.current = null;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [imageDialog]);

  // 工具栏动作：以中心为不动点缩放
  const zoomStep = (factor: number) =>
    setImgView((v) => {
      const cur = v.fit ? fitScaleRef.current : v.scale;
      const next = Math.min(16, Math.max(0.05, cur * factor));
      const k = next / cur;
      return { ...v, fit: false, scale: next, x: v.x * k, y: v.y * k };
    });
  const fitWindow = () => setImgView((v) => ({ ...v, fit: true, x: 0, y: 0 }));
  const actualSize = () => setImgView((v) => ({ ...v, fit: false, scale: 1, x: 0, y: 0 }));
  // 旋转后重置平移；适应窗口的缩放比会按宽高互换自动重算
  const rotateImg = (dir: 1 | -1) =>
    setImgView((v) => ({ ...v, rot: (v.rot + dir * 90 + 360) % 360, x: 0, y: 0 }));
  const flipImg = (axis: "h" | "v") =>
    setImgView((v) => (axis === "h" ? { ...v, flipH: !v.flipH } : { ...v, flipV: !v.flipV }));

  const [textDialog, setTextDialog] = useState<{
    path: string;
    content: string;
    edit: boolean;
    tabId: string;
    encoding?: string;
    /** 读取时的远端 mtime（unix 秒），保存时用于冲突检测 */
    mtime?: number;
  } | null>(null);
  const [textContent, setTextContent] = useState("");
  const [textSaving, setTextSaving] = useState(false);
  // 保存失败的行内提示：Tauri 中 window.alert 不会弹窗，必须在弹框内自行呈现
  const [textError, setTextError] = useState("");
  // 远端文件被外部修改时的确认文案（非空即弹出覆盖确认）
  const [conflictMsg, setConflictMsg] = useState("");
  // CodeMirror 编辑器视图引用（用于打开内置搜索/替换面板）
  const editorViewRef = useRef<EditorView | null>(null);

  useEffect(() => {
    if (storeTextDialog) {
      setTextDialog({
        path: storeTextDialog.path,
        content: storeTextDialog.content,
        edit: storeTextDialog.edit,
        tabId: storeTextDialog.tabId,
        encoding: storeTextDialog.encoding,
        mtime: storeTextDialog.mtime,
      });
      setTextContent(storeTextDialog.content);
      setTextError("");
      setConflictMsg("");
      setSftpTextDialog(null);
    }
  }, [storeTextDialog, setSftpTextDialog]);

  const {
    ref: textDialogRef,
    style: textDialogSize,
    startResize: startTextResize,
    startMove: startTextMove,
    maximized: textMaximized,
    toggleMaximize: toggleTextMaximize,
  } = useDialogResize(800, 600);

  const closeTextDialog = () => {
    setTextDialog(null);
    setTextError("");
    setConflictMsg("");
    editorViewRef.current = null;
    requestTerminalFocus();
  };

  /**
   * 保存文本。force=true 表示用户已确认「仍然覆盖」，跳过远端 mtime 冲突检测。
   * 失败不再静默关闭弹框：错误以行内提示呈现，编辑器内容保持不动。
   */
  const handleSaveText = async (force = false) => {
    if (!textDialog || textSaving) return;
    setTextSaving(true);
    setTextError("");
    try {
      try {
        // 主路径：SFTP 写入（按打开时检测到的编码写回，GBK 文件保持 GBK）
        await invoke("sftp_write_text", {
          tabId: textDialog.tabId,
          remotePath: textDialog.path,
          content: textContent,
          encoding: textDialog.encoding ?? null,
          expectedMtime: textDialog.mtime ?? null,
          force,
        });
      } catch (e) {
        const msg = String(e);
        // 冲突不是失败：弹确认框让用户决定覆盖还是返回
        if (msg.startsWith("CONFLICT:")) {
          setConflictMsg(msg.slice("CONFLICT:".length));
          return;
        }
        // 降级：SFTP 不可用时走 SSH exec 分块写入（Rust 侧按 encoding 编码，
        // 先写临时文件校验字节数再 mv，避免截断原文件）
        await invoke("write_remote_file_via_ssh", {
          tabId: textDialog.tabId,
          remotePath: textDialog.path,
          content: textContent,
          encoding: textDialog.encoding ?? null,
        });
      }
      closeTextDialog();
    } catch (e) {
      setTextError(`保存失败: ${e}`);
    } finally {
      setTextSaving(false);
    }
  };

  // 图片预览对话框（渲染在文本查看器之前，两者互不冲突）
  if (imageDialog) {
    const imgName = imageDialog.path.split("/").pop() || "图片";
    return createPortal(
      <div
        className="dialog-overlay"
        onClick={() => {
          setImageDialog(null);
          requestTerminalFocus();
        }}
      >
        <div
          className={`dialog-content dialog-image-viewer${imgMaximized ? " is-maximized" : ""}`}
          ref={imgDialogRef}
          style={imgDialogSize}
          onClick={(e) => e.stopPropagation()}
        >
          {/* 8 向拖拽把手：最大化时隐藏，与文本弹框一致 */}
          {!imgMaximized && (
            <>
              <div className="resize-handle resize-handle-n" onMouseDown={startImgResize("n")} />
              <div className="resize-handle resize-handle-s" onMouseDown={startImgResize("s")} />
              <div className="resize-handle resize-handle-w" onMouseDown={startImgResize("w")} />
              <div className="resize-handle resize-handle-e" onMouseDown={startImgResize("e")} />
              <div className="resize-handle resize-handle-nw" onMouseDown={startImgResize("nw")} />
              <div className="resize-handle resize-handle-ne" onMouseDown={startImgResize("ne")} />
              <div className="resize-handle resize-handle-sw" onMouseDown={startImgResize("sw")} />
              <div className="resize-handle resize-handle-se" onMouseDown={startImgResize("se")} />
            </>
          )}
          <div className="dialog-header" onMouseDown={startImgMove} onDoubleClick={toggleImgMaximize}>
            <MacDialogButtons onClose={() => setImageDialog(null)} />
            <h2>图片预览 — {imgName}</h2>
            <div className="dialog-header-actions">
              {/* 最大化 / 还原（双击标题栏同样生效） */}
              <button className="btn-icon" title={imgMaximized ? "还原" : "最大化"} onClick={toggleImgMaximize}>
                <Icon name={imgMaximized ? "minimize" : "maximize"} size={14} />
              </button>
              {useAppStore.getState().titleBarStyle !== "mac" && (
                <button className="btn-icon" onClick={() => setImageDialog(null)} title="关闭">
                  <Icon name="x" size={14} />
                </button>
              )}
            </div>
          </div>
          <div
            ref={imgBodyRef}
            className="dialog-body image-viewer-body"
            onMouseDown={onImgBodyMouseDown}
          >
            <img
              className="image-viewer-img"
              src={imageDialog.dataUrl}
              alt={imgName}
              draggable={false}
              style={{
                // 加载完成前隐藏，避免以原始尺寸闪现
                visibility: imgNatural ? "visible" : "hidden",
                transform: `translate(${imgView.x}px, ${imgView.y}px) rotate(${imgView.rot}deg) scale(${imgScale}) scaleX(${imgView.flipH ? -1 : 1}) scaleY(${imgView.flipV ? -1 : 1})`,
              }}
              onLoad={(e) => setImgNatural({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })}
              onClick={() => {
                // 拖动结束不视为点击，避免平移误触发模式切换
                if (imgDragMovedRef.current) { imgDragMovedRef.current = false; return; }
                // 单击图片：适应窗口 / 1:1 互相切换
                setImgView((v) => (v.fit ? { ...v, fit: false, scale: 1, x: 0, y: 0 } : { ...v, fit: true, x: 0, y: 0 }));
              }}
            />
          </div>
          <div className="dialog-footer">
            <div className="image-viewer-toolbar">
              <button className="image-viewer-tool" title="缩小" onClick={() => zoomStep(1 / 1.25)}><Icon name="minus" size={13} /></button>
              <span className="image-viewer-scale">{Math.round(imgScale * 100)}%</span>
              <button className="image-viewer-tool" title="放大" onClick={() => zoomStep(1.25)}><Icon name="plus" size={13} /></button>
              <button className="image-viewer-tool" title="适应窗口" onClick={fitWindow}>适应</button>
              <button className="image-viewer-tool" title="原始大小 (1:1)" onClick={actualSize}>1:1</button>
              <span className="image-viewer-sep" />
              <button className="image-viewer-tool" title="向左旋转 90°" onClick={() => rotateImg(-1)}><Icon name="rotateCcw" size={13} /></button>
              <button className="image-viewer-tool" title="向右旋转 90°" onClick={() => rotateImg(1)}><Icon name="rotateCw" size={13} /></button>
              <button className={`image-viewer-tool ${imgView.flipH ? "active" : ""}`} title="水平翻转" onClick={() => flipImg("h")}><Icon name="flipH" size={13} /></button>
              <button className={`image-viewer-tool ${imgView.flipV ? "active" : ""}`} title="垂直翻转" onClick={() => flipImg("v")}><Icon name="flipV" size={13} /></button>
            </div>
            <span className="image-viewer-hint">滚轮缩放 · 拖动平移 · 单击图片切换 适应/1:1</span>
            <button className="btn-secondary" onClick={() => setImageDialog(null)}>
              关闭
            </button>
          </div>
        </div>
      </div>,
      document.body
    );
  }

  if (!textDialog) return null;

  return createPortal(
    <>
      <div className="dialog-overlay" onClick={closeTextDialog}>
      <div
        className={`dialog-content dialog-text-editor${textDialog.edit ? "" : " is-readonly"}${textMaximized ? " is-maximized" : ""}`}
        ref={textDialogRef}
        style={textDialogSize}
        onClick={(e) => e.stopPropagation()}
      >
        {!textMaximized && (
          <>
            <div className="resize-handle resize-handle-n" onMouseDown={startTextResize("n")} />
            <div className="resize-handle resize-handle-s" onMouseDown={startTextResize("s")} />
            <div className="resize-handle resize-handle-w" onMouseDown={startTextResize("w")} />
            <div className="resize-handle resize-handle-e" onMouseDown={startTextResize("e")} />
            <div className="resize-handle resize-handle-nw" onMouseDown={startTextResize("nw")} />
            <div className="resize-handle resize-handle-ne" onMouseDown={startTextResize("ne")} />
            <div className="resize-handle resize-handle-sw" onMouseDown={startTextResize("sw")} />
            <div className="resize-handle resize-handle-se" onMouseDown={startTextResize("se")} />
          </>
        )}
        <div className="dialog-header" onMouseDown={startTextMove} onDoubleClick={toggleTextMaximize}>
          <MacDialogButtons onClose={closeTextDialog} />
          <h2>
            {textDialog.edit ? "编辑" : "查看"} — {textDialog.path.split("/").pop()}
            {/* 编码徽标：GBK 文件醒目提示，UTF-8 不显示减少噪音 */}
            {textDialog.encoding === "gbk" && <span className="text-editor-encoding-badge">GBK</span>}
          </h2>
          <div className="dialog-header-actions">
            {/* 打开 CodeMirror 内置搜索/替换面板（Ctrl+F 同样生效） */}
            <button
              className="btn-icon"
              title="搜索 / 替换 (Ctrl+F)"
              onClick={() => editorViewRef.current && openSearchPanel(editorViewRef.current)}
            >
              <Icon name="search" size={14} />
            </button>
            {/* 最大化 / 还原（双击标题栏同样生效） */}
            <button
              className="btn-icon"
              title={textMaximized ? "还原" : "最大化"}
              onClick={toggleTextMaximize}
            >
              <Icon name={textMaximized ? "minimize" : "maximize"} size={14} />
            </button>
            {useAppStore.getState().titleBarStyle !== "mac" && (
              <button className="btn-icon" onClick={closeTextDialog} title="关闭">
                <Icon name="x" size={14} />
              </button>
            )}
          </div>
        </div>
        <div className="dialog-body">
          <TextFileEditor
            key={`${textDialog.path}:${textDialog.encoding ?? ""}`}
            value={textContent}
            onChange={setTextContent}
            readOnly={!textDialog.edit}
            onSave={textDialog.edit ? handleSaveText : undefined}
            language={detectLanguage(textDialog.path)}
            tabSize={detectTabSize(textDialog.path)}
            viewRef={editorViewRef}
          />
        </div>
        {/* 保存失败行内提示：保持弹框与编辑内容不变，用户可修正后重试 */}
        {textError && (
          <div className="dialog-inline-error" role="alert">
            <Icon name="alert" size={13} />
            <span>{textError}</span>
          </div>
        )}
        <div className="dialog-footer">
          <button className="btn-secondary" onClick={closeTextDialog}>
            {textDialog.edit ? "取消" : "关闭"}
          </button>
          {textDialog.edit && (
            <button
              className="btn-primary"
              onClick={() => void handleSaveText()}
              disabled={textSaving}
            >
              {textSaving ? "保存中..." : "保存"}
            </button>
          )}
        </div>
      </div>
      </div>
      {/* 远端文件在打开后被改动：确认后才以 force 覆盖保存 */}
      {conflictMsg && (
        <ConfirmDialog
          title="远端文件已被修改"
          message={conflictMsg}
          detail="继续保存会覆盖远端的改动；如需保留对方改动，请返回后重新打开文件。"
          confirmLabel="仍然覆盖"
          cancelLabel="返回"
          onConfirm={() => {
            setConflictMsg("");
            void handleSaveText(true);
          }}
          onCancel={() => setConflictMsg("")}
        />
      )}
    </>,
    document.body
  );
}
