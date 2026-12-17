/**
 * 窗口背景图层。
 *
 * - 默认材质不渲染任何东西，继续使用 Rust 壳提供的 Windows Acrylic；
 * - 预设 / 自定义图片渲染在 `.app` 内的独立图层（z-index: -1），不拦截鼠标；
 * - 自定义图片只接受经严格校验的图片 data URL，避免把任意内容拼进 CSS。
 */
import { memo, useMemo, type CSSProperties } from 'react';
import {
  isBackgroundDataUrl,
  normalizeBackgroundSettings,
  type BackgroundChoice,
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
}

type BackdropStyle = CSSProperties & {
  '--bg-dim': string;
  '--bg-blur': string;
  '--bg-opacity': string;
  '--bg-brightness': string;
  '--bg-saturation': string;
};

export const BackgroundBackdrop = memo(function BackgroundBackdrop({
  choice,
  image,
  blur,
  transparency,
  dim,
  brightness,
  saturation,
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
  const artStyle = useMemo<CSSProperties | undefined>(
    () =>
      isCustom && safeImage !== null ? { backgroundImage: `url("${safeImage.dataUrl}")` } : undefined,
    [isCustom, safeImage],
  );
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
