/**
 * 窗口背景图层。
 *
 * - 默认材质不渲染任何东西，继续使用 Rust 壳提供的 Windows Acrylic；
 * - 预设 / 自定义图片渲染在 `.app` 内的独立图层（z-index: -1），不拦截鼠标；
 * - 自定义图片只接受经严格校验的图片 data URL，避免把任意内容拼进 CSS。
 * - 自定义图片支持大窗裁剪与便签选区：有裁剪时渲染两张同源图层（大窗 / 便签），
 *   由 `data-mode` + CSS 交叉淡入切换，因此在 200ms 窗口尺寸补间期间不会突然跳变。
 */
import { memo, useMemo, type CSSProperties } from 'react';
import {
  cropRectForMode,
  isBackgroundDataUrl,
  isValidImageSize,
  normalizeBackgroundCrop,
  normalizeBackgroundSettings,
  type BackgroundChoice,
  type BackgroundCrop,
  type CropRect,
  type StoredBackgroundImage,
} from '../lib/background';

export interface BackgroundBackdropProps {
  choice: BackgroundChoice;
  image: StoredBackgroundImage | null;
  blur: number;
  transparency: number;
  dim: number;
  brightness: number;
  saturation: number;
  /** 大窗裁剪 + 便签选区；缺省 / null 等价于整图自动（旧行为）。 */
  crop?: BackgroundCrop | null;
  /** 当前窗口形态，用于选择裁剪图层；缺省按 large。 */
  mode?: 'large' | 'note';
}

type BackdropStyle = CSSProperties & {
  '--bg-dim': string;
  '--bg-blur': string;
  '--bg-opacity': string;
  '--bg-brightness': string;
  '--bg-saturation': string;
};

type CropVars = CSSProperties & {
  '--bg-crop-x'?: string;
  '--bg-crop-y'?: string;
  '--bg-crop-w'?: string;
  '--bg-crop-h'?: string;
  '--bg-image-aspect'?: string;
};

function cropVars(rect: CropRect | null): CropVars {
  if (rect === null) return {};
  return {
    '--bg-crop-x': String(rect.x),
    '--bg-crop-y': String(rect.y),
    '--bg-crop-w': String(rect.width),
    '--bg-crop-h': String(rect.height),
  };
}

export const BackgroundBackdrop = memo(function BackgroundBackdrop({
  choice,
  image,
  blur,
  transparency,
  dim,
  brightness,
  saturation,
  crop,
  mode = 'large',
}: BackgroundBackdropProps) {
  // 大图 data URL 的校验与 url("…") 拼接只在图片对象变化时执行；App 因扫描事件重渲染时复用结果。
  const safeImage = useMemo(
    () => (image !== null && isBackgroundDataUrl(image.dataUrl) ? image : null),
    [image],
  );
  const settings = normalizeBackgroundSettings({
    choice,
    blur,
    transparency,
    dim,
    brightness,
    saturation,
  });
  const isCustom = settings.choice === 'custom';
  // 所有 Hook 都必须在提前 return 之前调用，保证 default ↔ 预设切换时 Hook 顺序稳定。
  const safeCrop = useMemo(() => normalizeBackgroundCrop(crop), [crop]);
  const artStyle = useMemo<CSSProperties | undefined>(
    () =>
      isCustom && safeImage !== null ? { backgroundImage: `url("${safeImage.dataUrl}")` } : undefined,
    [isCustom, safeImage],
  );
  const largeCropRect = isCustom && safeImage !== null
    ? cropRectForMode(safeCrop, 'large', safeImage.width, safeImage.height)
    : null;
  const noteCropRect = isCustom && safeImage !== null
    ? cropRectForMode(safeCrop, 'note', safeImage.width, safeImage.height)
    : null;
  const hasCropLayers = isCustom && safeImage !== null && (largeCropRect !== null || noteCropRect !== null);
  const imageAspect =
    safeImage !== null &&
    typeof safeImage.width === 'number' &&
    typeof safeImage.height === 'number' &&
    isValidImageSize(safeImage.width, safeImage.height)
      ? safeImage.width / safeImage.height
      : null;
  if (settings.choice === 'default') return null;
  // 透明度 100% 时整个背景层完全淡出，交回默认材质（与设置预览一致）。
  if (settings.transparency >= 100) return null;
  if (isCustom && safeImage === null) return null;

  const backdropStyle: BackdropStyle = {
    '--bg-dim': String(settings.dim / 100),
    '--bg-blur': `${settings.blur}px`,
    '--bg-opacity': String((100 - settings.transparency) / 100),
    '--bg-brightness': String(settings.brightness / 100),
    '--bg-saturation': String(settings.saturation / 100),
  };

  if (hasCropLayers) {
    const layerStyle = (rect: CropRect | null): CSSProperties => ({
      ...artStyle,
      ...cropVars(rect),
      ...(rect !== null && imageAspect !== null
        ? { '--bg-image-aspect': String(imageAspect) }
        : {}),
    });
    const layerClass = (rect: CropRect | null): string =>
      `app__backdrop__art app__backdrop__art--layer${
        rect !== null ? ' app__backdrop__art--cropped' : ''
      }${rect !== null && imageAspect !== null ? ' app__backdrop__art--aspect-fit' : ''}`;

    return (
      <div
        className="app__backdrop"
        data-background={settings.choice}
        data-mode={mode}
        data-crop="split"
        style={backdropStyle}
        aria-hidden="true"
      >
        <div
          className={layerClass(largeCropRect)}
          data-crop-layer="large"
          style={layerStyle(largeCropRect)}
        />
        <div
          className={layerClass(noteCropRect)}
          data-crop-layer="note"
          style={layerStyle(noteCropRect)}
        />
        <div className="app__backdrop__scrim" />
      </div>
    );
  }

  return (
    <div
      className="app__backdrop"
      data-background={settings.choice}
      style={backdropStyle}
      aria-hidden="true"
    >
      <div
        className={`app__backdrop__art${isCustom ? '' : ` bg-art--${settings.choice}`}`}
        style={artStyle}
      />
      <div className="app__backdrop__scrim" />
    </div>
  );
});
