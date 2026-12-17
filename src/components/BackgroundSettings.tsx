/**
 * 窗口背景设置区域：内置氛围 / 自定义本机图片 / 实时预览 / 画面调节。
 *
 * 仅负责受控 UI：持久化、文件读取、错误归一与图片状态都由上层注入的 props 完成。
 * 预览与 App 根节点复用同一套 `.app__backdrop*` 结构与 `.bg-art--*` 预设 class，
 * 具体样式见 `styles/background.css`。
 *
 * 画面调节共 5 个滑杆（顺序固定）：模糊、透明度、遮罩、亮度、饱和度。
 * 每个值都只以 props 注入并原样回传；default 材质不使用这些数值，但 UI 仍保留受控值。
 */
import {
  useId,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type ReactElement,
} from 'react';
import {
  BACKGROUND_BLUR_MAX,
  BACKGROUND_BLUR_MIN,
  BACKGROUND_BRIGHTNESS_MAX,
  BACKGROUND_BRIGHTNESS_MIN,
  BACKGROUND_DIM_MAX,
  BACKGROUND_DIM_MIN,
  BACKGROUND_PRESETS,
  isBackgroundDataUrl,
  BACKGROUND_SATURATION_MAX,
  BACKGROUND_SATURATION_MIN,
  BACKGROUND_TRANSPARENCY_MAX,
  BACKGROUND_TRANSPARENCY_MIN,
  cropRectForMode,
  isValidImageSize,
  type BackgroundChoice,
  type BackgroundCrop,
  type BackgroundSettings,
  type CropRect,
  type StoredBackgroundImage,
} from '../lib/background';
import { BackgroundCropEditor } from './BackgroundCropEditor';
import { ActivityIcon, CheckIcon, PlusIcon } from './icons';

export interface BackgroundSettingsProps {
  settings: BackgroundSettings;
  crop: BackgroundCrop;
  customImage: StoredBackgroundImage | null;
  busy: boolean;
  error: string | null;
  onChoice: (choice: BackgroundChoice) => void;
  onBlurChange: (value: number) => void;
  onTransparencyChange: (value: number) => void;
  onDimChange: (value: number) => void;
  onBrightnessChange: (value: number) => void;
  onSaturationChange: (value: number) => void;
  onChooseImage: (file: File) => void | Promise<void>;
  onApplyCrop: (
    crop: BackgroundCrop,
    imageSize: { width: number; height: number },
  ) => void | boolean | Promise<void | boolean>;
  onRemoveImage: () => void | Promise<void>;
  onReset: () => void;
  onClearError: () => void;
}

/** default 时 App 走真实 Acrylic；预览用一个静态的中性近似（遮罩 55%、无模糊、无画面调节）。 */
const DEFAULT_PREVIEW_DIM = 0.55;

type CropCssVars = CSSProperties & {
  '--bg-crop-x'?: string;
  '--bg-crop-y'?: string;
  '--bg-crop-w'?: string;
  '--bg-crop-h'?: string;
  '--bg-image-aspect'?: string;
};

function cropCssVars(rect: CropRect | null): CropCssVars {
  if (rect === null) return {};
  return {
    '--bg-crop-x': String(rect.x),
    '--bg-crop-y': String(rect.y),
    '--bg-crop-w': String(rect.width),
    '--bg-crop-h': String(rect.height),
  };
}

type TuningKey = 'blur' | 'transparency' | 'dim' | 'brightness' | 'saturation';

interface TuningSpec {
  key: TuningKey;
  label: string;
  unit: 'px' | '%';
  id: string;
  min: number;
  max: number;
  value: number;
  onChange: (value: number) => void;
}

/** 把 dataUrl 安全地包进 CSS url("…")，避免引号 / 反斜杠 / 换行破坏声明。 */
function toCssUrl(dataUrl: string): string {
  const escaped = dataUrl
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\r\n]/g, '');
  return `url("${escaped}")`;
}

/**
 * 执行可能返回 Promise 的回调：
 * - 同步调用，避免把业务回调整体推迟到微任务（父组件与测试都能立刻观察到调用）；
 * - 吞掉拒绝与同步异常——失败原因由上层通过 `error` prop 呈现，不能让未处理拒绝打断面板。
 */
function runSettled(action: () => void | Promise<void>): void {
  try {
    void Promise.resolve(action()).catch(() => {
      /* 失败由 error prop 展示，这里只阻止未处理拒绝 */
    });
  } catch {
    /* 同步抛错同样不打断 UI */
  }
}

export function BackgroundSettings({
  settings,
  crop,
  customImage,
  busy,
  error,
  onChoice,
  onBlurChange,
  onTransparencyChange,
  onDimChange,
  onBrightnessChange,
  onSaturationChange,
  onChooseImage,
  onApplyCrop,
  onRemoveImage,
  onReset,
  onClearError,
}: BackgroundSettingsProps): ReactElement {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cropSectionRef = useRef<HTMLDivElement>(null);
  const cropTriggerRef = useRef<HTMLButtonElement>(null);
  const cropWasOpenRef = useRef(false);
  const uid = useId();
  const titleId = `${uid}-bg-title`;
  const blurId = `${uid}-bg-blur`;
  const transparencyId = `${uid}-bg-transparency`;
  const dimId = `${uid}-bg-dim`;
  const brightnessId = `${uid}-bg-brightness`;
  const saturationId = `${uid}-bg-saturation`;
  const sliderHintId = `${uid}-bg-slider-hint`;
  const uploadHintId = `${uid}-bg-upload-hint`;
  const fileInputId = `${uid}-bg-file`;
  const cropEditorId = `${uid}-bg-crop-editor`;
  const [cropEditorOpen, setCropEditorOpen] = useState(false);
  const [previewMode, setPreviewMode] = useState<'large' | 'note'>('large');

  // 预览也做一次 data URL 校验：不把未经校验的字符串交给 CSS url() / img src。
  const safeCustomImage = useMemo(
    () => (customImage !== null && isBackgroundDataUrl(customImage.dataUrl) ? customImage : null),
    [customImage],
  );
  const hasCustomImage = safeCustomImage !== null;
  const isDefault = settings.choice === 'default';
  const slidersDisabled = busy || isDefault;

  const openFilePicker = (): void => {
    if (busy) return;
    fileInputRef.current?.click();
  };

  const handleChooseOption = (choice: BackgroundChoice): void => {
    if (busy) return;
    onClearError();
    if (choice === 'custom' && !hasCustomImage) {
      // 还没有图片：先选文件，不改 choice；选中与否由上层在图片保存成功后决定。
      setCropEditorOpen(false);
      openFilePicker();
      return;
    }
    onChoice(choice);
  };

  const handlePickImage = (): void => {
    if (busy) return;
    onClearError();
    setCropEditorOpen(false);
    openFilePicker();
  };

  const handleRemoveImage = (): void => {
    if (busy) return;
    onClearError();
    setCropEditorOpen(false);
    runSettled(() => onRemoveImage());
  };

  const handleReset = (): void => {
    if (busy) return;
    onClearError();
    setCropEditorOpen(false);
    onReset();
  };

  const handleToggleCrop = (): void => {
    if (busy || !hasCustomImage) return;
    onClearError();
    setCropEditorOpen((open) => !open);
  };

  const handleCropApply = async (
    nextCrop: BackgroundCrop,
    imageSize: { width: number; height: number },
  ): Promise<boolean> => {
    try {
      const result = await onApplyCrop(nextCrop, imageSize);
      if (result === false) return false;
      setCropEditorOpen(false);
      return true;
    } catch {
      return false;
    }
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.currentTarget.files?.[0];
    // 先取文件再清空 value：同一张图片再次选择时也会触发 change。
    event.currentTarget.value = '';
    if (busy || file === undefined) return;
    onClearError();
    setCropEditorOpen(false);
    runSettled(() => onChooseImage(file));
  };

  // 打开裁剪编辑器后把它滚进可视区域（设置表单内部可滚动）。
  useEffect(() => {
    if (!cropEditorOpen) return;
    const node = cropSectionRef.current;
    if (node !== null && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'nearest' });
    }
  }, [cropEditorOpen]);

  // 应用 / 取消 / 再次点「裁剪」关闭编辑器后，把键盘焦点还给触发按钮；
  // 否则焦点随编辑器卸载落到 body，Tab 又会从页面开头开始。
  useEffect(() => {
    if (cropEditorOpen) {
      cropWasOpenRef.current = true;
      return;
    }
    if (!cropWasOpenRef.current) return;
    cropWasOpenRef.current = false;
    cropTriggerRef.current?.focus({ preventScroll: true });
  }, [cropEditorOpen]);

  /** 滑杆共用：禁用时忽略；解析为 number 后先清错再回传。 */
  const applyRangeChange = (
    event: ChangeEvent<HTMLInputElement>,
    apply: (value: number) => void,
  ): void => {
    if (slidersDisabled) return;
    const value = Number(event.currentTarget.value);
    if (!Number.isFinite(value)) return;
    onClearError();
    apply(value);
  };

  // 预览：default、透明度 100%、或 custom 但没有合法图片时，App 不渲染背景层；
  // 统一展示与“默认材质”相同的静态近似（遮罩 55%、无模糊、无画面调节），保持与真实窗口一致。
  const usesDefaultPreview =
    isDefault || settings.transparency >= 100 || (settings.choice === 'custom' && !hasCustomImage);
  const previewTransparency = usesDefaultPreview ? 0 : settings.transparency;
  const previewBrightness = usesDefaultPreview ? 100 : settings.brightness;
  const previewSaturation = usesDefaultPreview ? 100 : settings.saturation;
  const previewStyle = {
    '--bg-dim': String(usesDefaultPreview ? DEFAULT_PREVIEW_DIM : settings.dim / 100),
    '--bg-blur': `${usesDefaultPreview ? 0 : settings.blur}px`,
    '--bg-opacity': String((100 - previewTransparency) / 100),
    '--bg-brightness': String(previewBrightness / 100),
    '--bg-saturation': String(previewSaturation / 100),
  } as CSSProperties;
  const previewArtClass = usesDefaultPreview
    ? 'bg-art--default'
    : settings.choice === 'custom'
      ? null
      : `bg-art--${settings.choice}`;
  const previewCropRect =
    !usesDefaultPreview && settings.choice === 'custom' && safeCustomImage !== null
      ? cropRectForMode(crop, previewMode, safeCustomImage.width, safeCustomImage.height)
      : null;
  const previewImageAspect =
    safeCustomImage !== null &&
    typeof safeCustomImage.width === 'number' &&
    typeof safeCustomImage.height === 'number' &&
    isValidImageSize(safeCustomImage.width, safeCustomImage.height)
      ? safeCustomImage.width / safeCustomImage.height
      : null;
  const previewArtStyle = useMemo<CropCssVars | undefined>(() => {
    if (usesDefaultPreview || settings.choice !== 'custom' || safeCustomImage === null) {
      return undefined;
    }
    return {
      backgroundImage: toCssUrl(safeCustomImage.dataUrl),
      ...cropCssVars(previewCropRect),
      ...(previewCropRect !== null && previewImageAspect !== null
        ? { '--bg-image-aspect': String(previewImageAspect) }
        : {}),
    };
  }, [safeCustomImage, settings.choice, usesDefaultPreview, previewCropRect, previewImageAspect]);

  const optionTitle = (choice: BackgroundChoice, label: string): string => {
    if (choice === 'default') return '使用默认材质（系统 Acrylic）';
    if (choice === 'custom') {
      return safeCustomImage !== null
        ? `使用自定义图片：${safeCustomImage.name}`
        : '选择本机图片作为背景';
    }
    return `使用${label}背景`;
  };

  const tunings: readonly TuningSpec[] = [
    {
      key: 'blur',
      label: '模糊',
      unit: 'px',
      id: blurId,
      min: BACKGROUND_BLUR_MIN,
      max: BACKGROUND_BLUR_MAX,
      value: settings.blur,
      onChange: onBlurChange,
    },
    {
      key: 'transparency',
      label: '透明度',
      unit: '%',
      id: transparencyId,
      min: BACKGROUND_TRANSPARENCY_MIN,
      max: BACKGROUND_TRANSPARENCY_MAX,
      value: settings.transparency,
      onChange: onTransparencyChange,
    },
    {
      key: 'dim',
      label: '遮罩',
      unit: '%',
      id: dimId,
      min: BACKGROUND_DIM_MIN,
      max: BACKGROUND_DIM_MAX,
      value: settings.dim,
      onChange: onDimChange,
    },
    {
      key: 'brightness',
      label: '亮度',
      unit: '%',
      id: brightnessId,
      min: BACKGROUND_BRIGHTNESS_MIN,
      max: BACKGROUND_BRIGHTNESS_MAX,
      value: settings.brightness,
      onChange: onBrightnessChange,
    },
    {
      key: 'saturation',
      label: '饱和度',
      unit: '%',
      id: saturationId,
      min: BACKGROUND_SATURATION_MIN,
      max: BACKGROUND_SATURATION_MAX,
      value: settings.saturation,
      onChange: onSaturationChange,
    },
  ];

  const customSelected = settings.choice === 'custom';

  return (
    <section className="bg-settings" aria-labelledby={titleId} aria-busy={busy}>
      <header className="bg-settings__head">
        <div className="bg-settings__heading">
          <h3 className="bg-settings__title" id={titleId}>
            窗口背景
          </h3>
          <p className="bg-settings__subtitle">选择内置氛围或本机图片，立即生效并自动保存</p>
        </div>
        <button
          type="button"
          className="btn btn--tiny bg-settings__reset"
          onClick={handleReset}
          disabled={busy}
        >
          恢复默认
        </button>
      </header>

      {busy ? (
        <p className="bg-status" role="status" aria-live="polite">
          <span className="bg-status__spinner" aria-hidden="true" />
          正在保存背景…
        </p>
      ) : null}

      {error !== null ? (
        <div className="bg-error" role="alert">
          <span className="bg-error__text">{error}</span>
          <button type="button" className="btn btn--tiny bg-error__dismiss" onClick={onClearError}>
            知道了
          </button>
        </div>
      ) : null}

      <div className="bg-settings__layout">
        <div className="bg-settings__col bg-settings__col--preview">
          <div className="appearance-preview__modes" role="group" aria-label="预览窗口形态">
            <button
              type="button"
              className={`appearance-preview__mode${
                previewMode === 'large' ? ' appearance-preview__mode--active' : ''
              }`}
              aria-pressed={previewMode === 'large'}
              aria-label="预览大窗形态"
              onClick={() => setPreviewMode('large')}
            >
              大窗
            </button>
            <button
              type="button"
              className={`appearance-preview__mode${
                previewMode === 'note' ? ' appearance-preview__mode--active' : ''
              }`}
              aria-pressed={previewMode === 'note'}
              aria-label="预览便签形态"
              onClick={() => setPreviewMode('note')}
            >
              便签
            </button>
          </div>
          <div
            className="appearance-preview"
            data-preview-mode={previewMode}
            aria-hidden="true"
          >
            <div
              className="app__backdrop"
              data-background={settings.choice}
              data-mode={previewMode}
              style={previewStyle}
            >
              <div
                className={`app__backdrop__art${
                  previewArtClass === null ? '' : ` ${previewArtClass}`
                }${previewCropRect !== null ? ' app__backdrop__art--cropped' : ''}${
                  previewCropRect !== null && previewImageAspect !== null
                    ? ' app__backdrop__art--aspect-fit'
                    : ''
                }`}
                style={previewArtStyle}
              />
              <div className="app__backdrop__scrim" />
            </div>
            <div className="appearance-preview__content">
              <div className="appearance-preview__bar">
                <span className="appearance-preview__mark">
                  <ActivityIcon size={10} />
                </span>
                <span className="appearance-preview__brand">文件动态</span>
                <span className="appearance-preview__status">
                  <span className="appearance-preview__dot" />
                  在线
                </span>
              </div>
              <div className="appearance-preview__body">
                <div className="appearance-preview__title">今日新增 · 3</div>
                <div className="appearance-preview__rows">
                  <div className="appearance-preview__row">
                    <span className="appearance-preview__glyph">+</span>
                    <span className="appearance-preview__name">季度报告.pdf</span>
                    <span className="appearance-preview__time">刚刚</span>
                  </div>
                  <div className="appearance-preview__row">
                    <span className="appearance-preview__glyph">+</span>
                    <span className="appearance-preview__name">设计稿-终版.fig</span>
                    <span className="appearance-preview__time">2 分钟前</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div className="bg-settings__col bg-settings__col--controls">
          <div className="bg-options" role="group" aria-label="背景样式">
            {BACKGROUND_PRESETS.map((preset) => {
              const selected = settings.choice === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`bg-option${selected ? ' bg-option--selected' : ''}`}
                  aria-pressed={selected}
                  title={optionTitle(preset.id, preset.label)}
                  disabled={busy}
                  data-choice={preset.id}
                  onClick={() => handleChooseOption(preset.id)}
                >
                  <span className="bg-option__swatch">
                    <span
                      className={`bg-option__art bg-art bg-art--${preset.id}`}
                      aria-hidden="true"
                    />
                    {selected ? (
                      <span className="bg-option__check" aria-hidden="true">
                        <CheckIcon size={11} />
                      </span>
                    ) : null}
                  </span>
                  <span className="bg-option__label">{preset.label}</span>
                </button>
              );
            })}

            <button
              type="button"
              className={`bg-option${customSelected ? ' bg-option--selected' : ''}`}
              aria-pressed={customSelected}
              title={optionTitle('custom', '自定义')}
              disabled={busy}
              data-choice="custom"
              onClick={() => handleChooseOption('custom')}
            >
              <span
                className={`bg-option__swatch${
                  hasCustomImage ? '' : ' bg-option__swatch--empty'
                }`}
              >
                {safeCustomImage !== null ? (
                  <img
                    className="bg-option__img"
                    src={safeCustomImage.dataUrl}
                    alt=""
                    draggable={false}
                  />
                ) : (
                  <span className="bg-option__add" aria-hidden="true">
                    <PlusIcon size={15} />
                  </span>
                )}
                {customSelected ? (
                  <span className="bg-option__check" aria-hidden="true">
                    <CheckIcon size={11} />
                  </span>
                ) : null}
              </span>
              <span className="bg-option__label">自定义</span>
            </button>
          </div>

          {safeCustomImage !== null ? (
            <div className="bg-custom-file">
              <span className="bg-custom-file__name" title={safeCustomImage.name}>
                {safeCustomImage.name}
              </span>
              <span className="bg-custom-file__actions">
                <button
                  ref={cropTriggerRef}
                  type="button"
                  className="btn btn--tiny bg-custom-file__crop"
                  onClick={handleToggleCrop}
                  disabled={busy}
                  aria-expanded={cropEditorOpen}
                  aria-controls={cropEditorId}
                  title="自定义大窗裁剪与便签显示区域"
                >
                  裁剪
                </button>
                <button
                  type="button"
                  className="btn btn--tiny"
                  onClick={handlePickImage}
                  disabled={busy}
                >
                  更换图片
                </button>
                <button
                  type="button"
                  className="btn btn--tiny bg-custom-file__remove"
                  onClick={handleRemoveImage}
                  disabled={busy}
                >
                  移除图片
                </button>
              </span>
            </div>
          ) : customSelected ? (
            <div className="bg-custom-file">
              <span className="bg-custom-file__empty">尚未选择图片</span>
              <button
                type="button"
                className="btn btn--tiny"
                onClick={handlePickImage}
                disabled={busy}
              >
                选择图片
              </button>
            </div>
          ) : null}

          <p className="bg-upload-hint" id={uploadHintId}>
            支持 JPG / PNG / WebP / GIF / BMP，单张不超过 8 MB。图片仅保存在本机，不会上传。
          </p>
        </div>
      </div>

      {safeCustomImage !== null && cropEditorOpen ? (
        <div className="bg-crop-host" id={cropEditorId} ref={cropSectionRef}>
          <BackgroundCropEditor
            image={safeCustomImage}
            crop={crop}
            busy={busy}
            onApply={handleCropApply}
            onCancel={() => setCropEditorOpen(false)}
          />
        </div>
      ) : null}

      <div className="bg-tunings" role="group" aria-label="背景调节">
        {tunings.map((tuning) => (
          <div className="bg-slider" key={tuning.key} data-tuning={tuning.key}>
            <div className="bg-slider__head">
              <label className="bg-slider__label" htmlFor={tuning.id}>
                {tuning.label}
              </label>
              <output className="bg-slider__value" htmlFor={tuning.id}>
                {tuning.value}
                {tuning.unit}
              </output>
            </div>
            <input
              id={tuning.id}
              className="bg-slider__range"
              type="range"
              min={tuning.min}
              max={tuning.max}
              step={1}
              value={tuning.value}
              disabled={slidersDisabled}
              aria-valuetext={`${tuning.value}${tuning.unit}`}
              aria-describedby={sliderHintId}
              onChange={(event) => applyRangeChange(event, tuning.onChange)}
            />
          </div>
        ))}

        <p className="bg-sliders__hint" id={sliderHintId}>
          {isDefault
            ? '默认材质不叠加自定义背景，选择预设或图片后可调节'
            : '透明度越高背景越淡，逐渐透出默认材质；遮罩越强文字越清晰；模糊柔化细节，亮度/饱和度微调画面。'}
        </p>
      </div>

      <input
        ref={fileInputRef}
        id={fileInputId}
        className="visually-hidden"
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif,image/bmp"
        aria-label="选择背景图片"
        aria-describedby={uploadHintId}
        disabled={busy}
        tabIndex={-1}
        onChange={handleFileChange}
      />
    </section>
  );
}
