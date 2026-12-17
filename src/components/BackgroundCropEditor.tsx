/**
 * 自定义背景裁剪编辑器。
 *
 * - 大窗（760×560）与便签（340×430）分别维护一个保持窗口宽高比的选区；
 * - 便签可选「自动缩放（原行为）」或「自定义选区」；
 * - 拖动选区移动、拖动 8 个手柄缩放、在图片空白处拖拽即可重新框选；
 * - 焦点在选区上时：方向键移动，Shift + 方向键缩放；
 * - 打开期间只改本地草稿，点「应用裁剪」才回传上层持久化。
 */
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  CROP_TARGET_ASPECT,
  cropRectForCover,
  cropRectForMode,
  cropRectFromDrag,
  isValidImageSize,
  moveCropRect,
  normalizeBackgroundCrop,
  resizeCropRect,
  type BackgroundCrop,
  type CropHandle,
  type CropRect,
  type CropTarget,
  type StoredBackgroundImage,
} from '../lib/background';

export interface BackgroundCropEditorProps {
  image: StoredBackgroundImage;
  crop: BackgroundCrop;
  busy: boolean;
  /** 返回 false 表示保存失败（编辑器保持打开，错误由上层展示）。 */
  onApply: (
    crop: BackgroundCrop,
    imageSize: { width: number; height: number },
  ) => void | boolean | Promise<void | boolean>;
  onCancel: () => void;
}

interface ImageSize {
  width: number;
  height: number;
}

interface DragSession {
  kind: 'move' | 'resize' | 'draw';
  handle?: CropHandle;
  pointerId?: number;
  startX: number;
  startY: number;
  startRect: CropRect;
  startNorm: { x: number; y: number };
  stage: { left: number; top: number; width: number; height: number };
  target: CropTarget;
}

const HANDLES: readonly CropHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

const TARGET_LABEL: Readonly<Record<CropTarget, string>> = {
  large: '大窗',
  note: '便签',
};

const TARGET_SIZE: Readonly<Record<CropTarget, string>> = {
  large: '760×560',
  note: '340×430',
};

function initialSizeFromImage(image: StoredBackgroundImage): ImageSize | null {
  if (
    image.width !== undefined &&
    image.height !== undefined &&
    isValidImageSize(image.width, image.height)
  ) {
    return { width: Math.round(image.width), height: Math.round(image.height) };
  }
  return null;
}

function percent(value: number): string {
  return String(Math.round(value * 100));
}

function cropFrameStyle(rect: CropRect): CSSProperties {
  return {
    left: `${rect.x * 100}%`,
    top: `${rect.y * 100}%`,
    width: `${rect.width * 100}%`,
    height: `${rect.height * 100}%`,
  };
}

function normalizePointer(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

export function BackgroundCropEditor({
  image,
  crop,
  busy,
  onApply,
  onCancel,
}: BackgroundCropEditorProps) {
  const uid = useId();
  const noteRadioName = `${uid}-note-mode`;
  const hintId = `${uid}-crop-hint`;
  const largeHintId = `${uid}-crop-large-hint`;

  const [draft, setDraft] = useState<BackgroundCrop>(() => normalizeBackgroundCrop(crop));
  const [target, setTarget] = useState<CropTarget>('large');
  const [size, setSize] = useState<ImageSize | null>(() => initialSizeFromImage(image));
  const [loadError, setLoadError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [dragSession, setDragSession] = useState<DragSession | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);

  const targetAspect = CROP_TARGET_ASPECT[target];
  const editable = target === 'large' || draft.noteMode === 'custom';

  const autoLargeRect = size === null ? null : cropRectForCover(size.width, size.height, CROP_TARGET_ASPECT.large);
  const autoNoteRect =
    size === null
      ? null
      : cropRectForMode(draft, 'note', size.width, size.height) ??
        cropRectForCover(size.width, size.height, CROP_TARGET_ASPECT.note);

  const activeRect: CropRect | null =
    target === 'large'
      ? draft.large ?? autoLargeRect
      : draft.noteMode === 'custom'
        ? draft.note ?? autoNoteRect
        : autoNoteRect;

  const setDraftRect = useCallback((which: CropTarget, next: CropRect): void => {
    setDraft((previous) =>
      which === 'large' ? { ...previous, large: next } : { ...previous, note: next },
    );
  }, []);

  // 图片尺寸就绪前就点了「自定义选区」时，拿到尺寸后补上默认便签选区，
  // 避免草稿停留在 custom 但 note 为空（应用时会被归一化回 auto）。
  useEffect(() => {
    if (size === null) return;
    setDraft((previous) => {
      if (previous.noteMode !== 'custom' || previous.note !== null) return previous;
      const fallback =
        cropRectForMode(previous, 'note', size.width, size.height) ??
        cropRectForCover(size.width, size.height, CROP_TARGET_ASPECT.note);
      return fallback === null ? previous : { ...previous, note: fallback };
    });
  }, [size]);

  const handleImageLoad = (event: React.SyntheticEvent<HTMLImageElement>): void => {
    const { naturalWidth, naturalHeight } = event.currentTarget;
    if (isValidImageSize(naturalWidth, naturalHeight)) {
      setSize({ width: naturalWidth, height: naturalHeight });
      setLoadError(null);
    }
  };

  const handleImageError = (): void => {
    setLoadError('图片解码失败，暂时无法裁剪。请取消后重新选择图片。');
  };

  const beginDrag = (
    event: ReactPointerEvent<HTMLElement>,
    kind: DragSession['kind'],
    handle?: CropHandle,
  ): void => {
    if (!editable || size === null || event.button !== 0) return;
    if (kind !== 'draw' && activeRect === null) return;
    const stage = stageRef.current;
    const bounds = stage?.getBoundingClientRect();
    if (stage === null || bounds === undefined || bounds.width <= 0 || bounds.height <= 0) return;
    const pointerId = typeof event.pointerId === 'number' ? event.pointerId : undefined;
    setDragSession({
      kind,
      handle,
      pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startRect: activeRect ?? { x: 0, y: 0, width: 1, height: 1 },
      startNorm: {
        x: (event.clientX - bounds.left) / bounds.width,
        y: (event.clientY - bounds.top) / bounds.height,
      },
      stage: { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height },
      target,
    });
    try {
      if (pointerId !== undefined) {
        (event.currentTarget as Element & { setPointerCapture?: (id: number) => void }).setPointerCapture?.(
          pointerId,
        );
      }
    } catch {
      // 指针捕获不可用时仍由 window 上的监听器收尾
    }
  };

  const handleFramePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!editable) return;
    event.stopPropagation();
    if (event.button !== 0) return;
    event.preventDefault();
    frameRef.current?.focus({ preventScroll: true });
    beginDrag(event, 'move');
  };

  const handleHandlePointerDown = (handle: CropHandle) => (event: ReactPointerEvent<HTMLSpanElement>): void => {
    if (!editable || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    beginDrag(event, 'resize', handle);
  };

  const handleStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!editable || size === null || event.button !== 0) return;
    if ((event.target as HTMLElement).closest('.bg-crop-frame') !== null) return;
    event.preventDefault();
    beginDrag(event, 'draw');
  };

  useEffect(() => {
    if (dragSession === null || size === null) return;
    const aspect = CROP_TARGET_ASPECT[dragSession.target];
    const matchesPointer = (event: PointerEvent): boolean =>
      dragSession.pointerId === undefined ||
      event.pointerId === undefined ||
      dragSession.pointerId === event.pointerId;

    const onMove = (event: PointerEvent): void => {
      if (!matchesPointer(event)) return;
      // 捕获丢失 / Alt+Tab 等情况可能收不到 pointerup：鼠标键已松开就结束拖动，
      // 避免回到窗口后指针悬停移动还继续拖动选区。
      if (event.pointerType === 'mouse' && event.buttons === 0) {
        setDragSession(null);
        return;
      }
      if (dragSession.stage.width <= 0 || dragSession.stage.height <= 0) return;
      const dx = (event.clientX - dragSession.startX) / dragSession.stage.width;
      const dy = (event.clientY - dragSession.startY) / dragSession.stage.height;
      if (dragSession.kind === 'move') {
        setDraftRect(dragSession.target, moveCropRect(dragSession.startRect, dx, dy));
        return;
      }
      if (dragSession.kind === 'resize' && dragSession.handle !== undefined) {
        setDraftRect(
          dragSession.target,
          resizeCropRect(
            dragSession.startRect,
            dragSession.handle,
            dx,
            dy,
            size.width,
            size.height,
            aspect,
          ),
        );
        return;
      }
      const end = {
        x: normalizePointer((event.clientX - dragSession.stage.left) / dragSession.stage.width),
        y: normalizePointer((event.clientY - dragSession.stage.top) / dragSession.stage.height),
      };
      const next = cropRectFromDrag(
        dragSession.startNorm,
        end,
        size.width,
        size.height,
        aspect,
      );
      if (next !== null) setDraftRect(dragSession.target, next);
    };

    const onEnd = (event: PointerEvent): void => {
      if (!matchesPointer(event)) return;
      setDragSession(null);
    };
    const onBlur = (): void => setDragSession(null);

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      window.removeEventListener('blur', onBlur);
    };
  }, [dragSession, setDraftRect, size]);

  const handleFrameKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (!editable || size === null || activeRect === null) return;
    const direction: Record<string, { dx: number; dy: number }> = {
      ArrowLeft: { dx: -1, dy: 0 },
      ArrowRight: { dx: 1, dy: 0 },
      ArrowUp: { dx: 0, dy: -1 },
      ArrowDown: { dx: 0, dy: 1 },
    };
    const move = direction[event.key];
    if (move === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    const step = event.shiftKey ? 0.02 : 0.01;
    let next: CropRect;
    if (event.shiftKey) {
      // 以左上角为锚点：向右 / 下放大，向左 / 上缩小；始终保持宽高比并夹在图片内。
      // 默认整图 cover 已经是该比例能取到的最大选区，继续放大会被边界夹住（不变）。
      const grow = event.key === 'ArrowRight' || event.key === 'ArrowDown';
      const delta = (grow ? 1 : -1) * step;
      next = resizeCropRect(
        activeRect,
        'se',
        delta,
        delta,
        size.width,
        size.height,
        targetAspect,
      );
    } else {
      next = moveCropRect(activeRect, move.dx * step, move.dy * step);
    }
    setDraftRect(target, next);
  };

  const handleTarget = (next: CropTarget): void => {
    setDragSession(null);
    setTarget(next);
  };

  const handleNoteMode = (mode: 'auto' | 'custom'): void => {
    setDraft((previous) => {
      if (mode === 'auto') return { ...previous, noteMode: 'auto' };
      let note = previous.note;
      if (note === null && size !== null) {
        note =
          cropRectForMode(previous, 'note', size.width, size.height) ??
          cropRectForCover(size.width, size.height, CROP_TARGET_ASPECT.note);
      }
      return { ...previous, noteMode: 'custom', note };
    });
  };

  const handleResetFraming = (): void => {
    setDraft((previous) =>
      target === 'large'
        ? { ...previous, large: null }
        : { ...previous, noteMode: 'auto', note: null },
    );
  };

  const handleApply = async (): Promise<void> => {
    if (applying || busy || size === null || loadError !== null) return;
    setApplying(true);
    try {
      await onApply(normalizeBackgroundCrop(draft), { ...size });
    } catch {
      // 保存失败由上层 error 提示；编辑器保持打开以便调整或重试。
    } finally {
      setApplying(false);
    }
  };

  const frameLabel = editable
    ? `${TARGET_LABEL[target]}裁剪选区`
    : '便签自动取景（只读，可在右侧选择自定义选区）';
  const frameDescId = target === 'large' ? largeHintId : hintId;

  return (
    <section className="bg-crop" aria-label="裁剪背景">
      <header className="bg-crop__head">
        <div className="bg-crop__heading">
          <h4 className="bg-crop__title">裁剪背景</h4>
          <p className="bg-crop__subtitle">
            拖动选区移动、拖边缘或四角缩放；也可以在图片上拖出一块新选区。点「应用裁剪」后保存。
          </p>
        </div>
        <button type="button" className="btn btn--tiny" onClick={onCancel} disabled={applying}>
          取消裁剪
        </button>
      </header>

      <div className="bg-crop__layout">
        <div className="bg-crop__stage-wrap">
          <div
            ref={stageRef}
            className="bg-crop-stage"
            data-target={target}
            onPointerDown={handleStagePointerDown}
          >
            <img
              className="bg-crop-stage__image"
              src={image.dataUrl}
              alt=""
              draggable={false}
              onLoad={handleImageLoad}
              onError={handleImageError}
            />
            {activeRect !== null && size !== null ? (
              <div
                ref={frameRef}
                className={`bg-crop-frame${editable ? '' : ' bg-crop-frame--ghost'}${
                  dragSession !== null ? ' bg-crop-frame--dragging' : ''
                }`}
                data-crop-frame={target}
                data-editable={editable ? 'true' : 'false'}
                style={cropFrameStyle(activeRect)}
                role="group"
                aria-label={frameLabel}
                aria-describedby={frameDescId}
                tabIndex={editable ? 0 : -1}
                onPointerDown={handleFramePointerDown}
                onKeyDown={handleFrameKeyDown}
              >
                {editable
                  ? HANDLES.map((handle) => (
                      <span
                        key={handle}
                        className={`bg-crop-frame__handle bg-crop-frame__handle--${handle}`}
                        data-crop-handle={handle}
                        aria-hidden="true"
                        onPointerDown={handleHandlePointerDown(handle)}
                      />
                    ))
                  : null}
              </div>
            ) : null}
          </div>
          {loadError !== null ? (
            <p className="bg-crop__load-error" role="alert">
              {loadError}
            </p>
          ) : activeRect !== null && size !== null ? (
            <p className="bg-crop__readout">
              {TARGET_LABEL[target]}选区：左 {percent(activeRect.x)}% · 上 {percent(activeRect.y)}% · 宽{' '}
              {percent(activeRect.width)}% · 高 {percent(activeRect.height)}%
            </p>
          ) : (
            <p className="bg-crop__readout" role="status">
              正在读取图片尺寸…
            </p>
          )}
        </div>

        <div className="bg-crop__controls">
          <div className="bg-crop__targets" role="group" aria-label="裁剪目标">
            {(['large', 'note'] as const).map((option) => (
              <button
                key={option}
                type="button"
                className={`bg-crop__target${target === option ? ' bg-crop__target--active' : ''}`}
                aria-pressed={target === option}
                onClick={() => handleTarget(option)}
              >
                <span className="bg-crop__target-name">{TARGET_LABEL[option]}</span>
                <span className="bg-crop__target-size">{TARGET_SIZE[option]}</span>
              </button>
            ))}
          </div>

          {target === 'large' ? (
            <p className="bg-crop__hint" id={largeHintId}>
              大窗裁剪决定 760×560 主界面显示图片的哪一部分；「恢复自动取景」就是原来的整图
              cover 铺满。选区会锁定大窗的宽高比，不会拉伸图片。
            </p>
          ) : (
            <>
              <fieldset className="bg-crop__note-mode">
                <legend className="bg-crop__legend">便签显示方式</legend>
                <label className="bg-crop__radio">
                  <input
                    type="radio"
                    name={noteRadioName}
                    checked={draft.noteMode === 'auto'}
                    onChange={() => handleNoteMode('auto')}
                  />
                  <span>自动缩放（原行为）</span>
                </label>
                <p className="bg-crop__hint">
                  沿用当前大窗裁剪后的画面，自动缩放并居中铺满 340×430 便签窗口。
                </p>
                <label className="bg-crop__radio">
                  <input
                    type="radio"
                    name={noteRadioName}
                    checked={draft.noteMode === 'custom'}
                    onChange={() => handleNoteMode('custom')}
                  />
                  <span>自定义选区</span>
                </label>
                <p className="bg-crop__hint" id={hintId}>
                  在左侧图片上框选便签窗口里要显示的区域。选区锁定 340×430 的宽高比；焦点在选区上时，方向键移动、Shift
                  + 方向键缩放（向左 / 上缩小，向右 / 下放大）。
                </p>
              </fieldset>
            </>
          )}

          <div className="bg-crop__actions">
            <button
              type="button"
              className="btn btn--tiny"
              onClick={handleResetFraming}
              disabled={busy || applying}
            >
              恢复自动取景
            </button>
            <span className="bg-crop__spacer" />
            <button type="button" className="btn btn--tiny" onClick={onCancel} disabled={applying}>
              取消
            </button>
            <button
              type="button"
              className="btn btn--tiny btn--primary"
              onClick={() => {
                void handleApply();
              }}
              disabled={busy || applying || size === null || loadError !== null}
            >
              {applying || busy ? '正在保存…' : '应用裁剪'}
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}
