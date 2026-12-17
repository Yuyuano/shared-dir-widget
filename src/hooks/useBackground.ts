/**
 * 自定义窗口背景的状态与持久化编排。
 *
 * - 选择与 5 项外观参数（模糊 / 透明度 / 遮罩 / 亮度 / 饱和度）写入 localStorage（同步，体积极小）；
 * - 大窗裁剪与便签选区（自动 / 自定义）写入独立的 localStorage 键；
 * - 自定义图片写入 IndexedDB（避免大图撑爆 localStorage），挂载时异步恢复；
 * - 所有修改即时生效并自动保存，不影响监控配置的“保存 / 取消”流程；
 * - 存储不可用、图片格式不符或读取失败时给出中文可读错误，且不破坏当前生效的背景。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BACKGROUND_BLUR_DEFAULT,
  BACKGROUND_BRIGHTNESS_DEFAULT,
  BACKGROUND_DIM_DEFAULT,
  BACKGROUND_SATURATION_DEFAULT,
  BACKGROUND_TRANSPARENCY_DEFAULT,
  DEFAULT_BACKGROUND_CROP,
  deleteBackgroundImage,
  isBackgroundChoice,
  isValidImageSize,
  loadBackgroundImage,
  loadBackgroundCrop,
  loadBackgroundSettings,
  normalizeBackgroundCrop,
  normalizeBackgroundSettings,
  readBackgroundImageFile,
  saveBackgroundImage,
  saveBackgroundCrop,
  saveBackgroundSettings,
  type BackgroundChoice,
  type BackgroundCrop,
  type BackgroundSettings,
  type StoredBackgroundImage,
} from '../lib/background';

export interface BackgroundController {
  settings: BackgroundSettings;
  /** 大窗裁剪 + 便签显示方式与选区（独立于 5 项外观参数）。 */
  crop: BackgroundCrop;
  /** 已保存在本机的自定义图片；选择其他预设时仍保留，便于随时切回。 */
  customImage: StoredBackgroundImage | null;
  busy: boolean;
  error: string | null;
  setChoice: (choice: BackgroundChoice) => void;
  setBlur: (value: number) => void;
  setTransparency: (value: number) => void;
  setDim: (value: number) => void;
  setBrightness: (value: number) => void;
  setSaturation: (value: number) => void;
  applyImageFile: (file: File) => Promise<boolean>;
  /** 保存裁剪（并把 `<img>` 量到的像素尺寸一并写入图片记录，供便签自动取景换算）。 */
  applyCrop: (
    crop: BackgroundCrop,
    imageSize?: { width: number; height: number } | null,
  ) => Promise<boolean>;
  removeImage: () => Promise<void>;
  reset: () => void;
  clearError: () => void;
}

function readableBackgroundError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message.trim();
  if (typeof error === 'string' && error.trim() !== '') return error.trim();
  return fallback;
}

export function useBackground(): BackgroundController {
  const [settings, setSettings] = useState<BackgroundSettings>(() =>
    normalizeBackgroundSettings(loadBackgroundSettings()),
  );
  const [crop, setCrop] = useState<BackgroundCrop>(() => normalizeBackgroundCrop(loadBackgroundCrop()));
  const [customImage, setCustomImage] = useState<StoredBackgroundImage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const settingsRef = useRef(settings);
  const imageRef = useRef<StoredBackgroundImage | null>(null);
  const busyRef = useRef(false);
  // 只有成功上传 / 移除才递增；启动恢复据此判断期间是否已有新的图片写入，避免失败的上传尝试
  // 错误地作废仍在进行的恢复结果。
  const imageGenerationRef = useRef(0);
  // 卸载令牌：卸载时递增，让仍在途的图片读写结果不得回写状态。
  const operationRef = useRef(0);

  /** 提交并持久化设置；localStorage 写失败时仍保留本次会话内的效果。 */
  const commitSettings = useCallback(
    (patch: Partial<Omit<BackgroundSettings, 'version'>>) => {
      const next = normalizeBackgroundSettings({ ...settingsRef.current, ...patch });
      settingsRef.current = next;
      setSettings(next);
      if (!saveBackgroundSettings(next)) {
        setError('背景设置无法保存到本机，仅在本次会话生效');
      }
    },
    [],
  );

  /** 提交并持久化裁剪偏好；localStorage 写失败时保留本次会话效果并提示。 */
  const commitCrop = useCallback((next: BackgroundCrop) => {
    const normalized = normalizeBackgroundCrop(next);
    setCrop(normalized);
    if (!saveBackgroundCrop(normalized)) {
      setError('背景裁剪设置无法保存到本机，仅在本次会话生效');
    }
  }, []);

  // 启动时恢复已保存的自定义图片；若记录写着 custom 但图片已丢失，回退默认材质。
  useEffect(() => {
    let cancelled = false;
    const generation = imageGenerationRef.current;
    const hydrateImage = async (): Promise<void> => {
      try {
        const image = await loadBackgroundImage();
        if (cancelled || imageGenerationRef.current !== generation) return;
        imageRef.current = image;
        setCustomImage(image);
        if (image === null && settingsRef.current.choice === 'custom') {
          const next = normalizeBackgroundSettings({ ...settingsRef.current, choice: 'default' });
          settingsRef.current = next;
          setSettings(next);
          setError('已保存的背景图片缺失或损坏，已回退到默认材质，请重新选择图片');
          // 后台修复元数据；这里失败不额外打扰用户，下一次仍会回退到默认材质。
          saveBackgroundSettings(next);
        }
      } catch (caught) {
        if (cancelled || imageGenerationRef.current !== generation) return;
        const detail = readableBackgroundError(caught, '请稍后重试');
        const wasCustom = settingsRef.current.choice === 'custom';
        if (wasCustom) {
          const next = normalizeBackgroundSettings({ ...settingsRef.current, choice: 'default' });
          settingsRef.current = next;
          setSettings(next);
          saveBackgroundSettings(next);
        }
        setError(
          `读取本机背景图片失败，${wasCustom ? '已回退到默认材质' : '自定义图片暂不可用'}：${detail}`,
        );
      }
    };
    void hydrateImage();
    return () => {
      cancelled = true;
      operationRef.current += 1;
    };
  }, []);

  const setChoice = useCallback(
    (choice: BackgroundChoice) => {
      if (!isBackgroundChoice(choice)) return;
      setError(null);
      if (choice === 'custom' && imageRef.current === null) {
        setError('请先选择一张背景图片');
        return;
      }
      commitSettings({ choice });
    },
    [commitSettings],
  );

  const setBlur = useCallback(
    (value: number) => {
      setError(null);
      commitSettings({ blur: value });
    },
    [commitSettings],
  );

  const setTransparency = useCallback(
    (value: number) => {
      setError(null);
      commitSettings({ transparency: value });
    },
    [commitSettings],
  );

  const setDim = useCallback(
    (value: number) => {
      setError(null);
      commitSettings({ dim: value });
    },
    [commitSettings],
  );

  const setBrightness = useCallback(
    (value: number) => {
      setError(null);
      commitSettings({ brightness: value });
    },
    [commitSettings],
  );

  const setSaturation = useCallback(
    (value: number) => {
      setError(null);
      commitSettings({ saturation: value });
    },
    [commitSettings],
  );

  const applyImageFile = useCallback(
    async (file: File): Promise<boolean> => {
      if (busyRef.current) return false;
      busyRef.current = true;
      const token = operationRef.current;
      setError(null);
      setBusy(true);
      try {
        const image = await readBackgroundImageFile(file);
        if (operationRef.current !== token) return false;
        await saveBackgroundImage(image);
        if (operationRef.current !== token) return false;
        imageGenerationRef.current += 1;
        imageRef.current = image;
        setCustomImage(image);
        // 清除恢复 / 上一次失败的旧错误；commitSettings 若写 localStorage 失败会重新设置错误。
        setError(null);
        commitSettings({ choice: 'custom' });
        // 新图片是一张全新的画面，旧图片上的选区没有意义，回到整图自动。
        commitCrop(DEFAULT_BACKGROUND_CROP);
        return true;
      } catch (caught) {
        if (operationRef.current === token) {
          setError(readableBackgroundError(caught, '保存背景图片失败，请重试'));
        }
        return false;
      } finally {
        if (operationRef.current === token) {
          busyRef.current = false;
          setBusy(false);
        }
      }
    },
    [commitCrop, commitSettings],
  );

  const applyCrop = useCallback(
    async (
      nextCrop: BackgroundCrop,
      imageSize?: { width: number; height: number } | null,
    ): Promise<boolean> => {
      if (busyRef.current) return false;
      const currentImage = imageRef.current;
      if (currentImage === null) {
        setError('请先选择一张背景图片');
        return false;
      }
      const normalized = normalizeBackgroundCrop(nextCrop);
      let nextImage = currentImage;
      if (
        imageSize !== null &&
        imageSize !== undefined &&
        isValidImageSize(imageSize.width, imageSize.height)
      ) {
        const width = Math.round(imageSize.width);
        const height = Math.round(imageSize.height);
        if (width > 0 && height > 0 && (currentImage.width !== width || currentImage.height !== height)) {
          nextImage = { ...currentImage, width, height };
        }
      }

      busyRef.current = true;
      const token = operationRef.current;
      setError(null);
      setBusy(true);
      try {
        if (nextImage !== currentImage) {
          await saveBackgroundImage(nextImage);
          if (operationRef.current !== token) return false;
          imageGenerationRef.current += 1;
          imageRef.current = nextImage;
          setCustomImage(nextImage);
        }
        // 裁剪偏好与图片记录分开持久化：localStorage 失败时仍本次生效并给出提示。
        commitCrop(normalized);
        return true;
      } catch (caught) {
        if (operationRef.current === token) {
          setError(readableBackgroundError(caught, '保存裁剪设置失败，请重试'));
        }
        return false;
      } finally {
        if (operationRef.current === token) {
          busyRef.current = false;
          setBusy(false);
        }
      }
    },
    [commitCrop],
  );

  const removeImage = useCallback(async (): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    const token = operationRef.current;
    setError(null);
    setBusy(true);
    try {
      await deleteBackgroundImage();
      if (operationRef.current !== token) return;
      imageGenerationRef.current += 1;
      imageRef.current = null;
      setCustomImage(null);
      setError(null);
      // 当前正用自定义图片时回退到默认材质；只是预存图片时保留原预设。
      commitSettings({ choice: settingsRef.current.choice === 'custom' ? 'default' : settingsRef.current.choice });
      commitCrop(DEFAULT_BACKGROUND_CROP);
    } catch (caught) {
      if (operationRef.current === token) {
        setError(readableBackgroundError(caught, '移除背景图片失败，请重试'));
      }
    } finally {
      if (operationRef.current === token) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }, [commitCrop, commitSettings]);

  const reset = useCallback(() => {
    setError(null);
    // 仅重置外观参数；已上传图片留待用户通过“移除图片”主动清除，方便再次切回。
    commitSettings({
      choice: 'default',
      blur: BACKGROUND_BLUR_DEFAULT,
      transparency: BACKGROUND_TRANSPARENCY_DEFAULT,
      dim: BACKGROUND_DIM_DEFAULT,
      brightness: BACKGROUND_BRIGHTNESS_DEFAULT,
      saturation: BACKGROUND_SATURATION_DEFAULT,
    });
    commitCrop(DEFAULT_BACKGROUND_CROP);
  }, [commitCrop, commitSettings]);

  const clearError = useCallback(() => setError(null), []);

  return {
    settings,
    crop,
    customImage,
    busy,
    error,
    setChoice,
    setBlur,
    setTransparency,
    setDim,
    setBrightness,
    setSaturation,
    applyImageFile,
    applyCrop,
    removeImage,
    reset,
    clearError,
  };
}
