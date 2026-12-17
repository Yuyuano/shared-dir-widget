/**
 * 设置面板（挂件内抽屉）。
 *
 * 流程（docs/agent-guides/frontend-ui.md §5、tauri-shell.md §3）：
 * 1. 前端按与 Rust 相同的规则校验；
 * 2. `update_config` 落盘 + 热更新；
 * 3. 若 roots / maxEntriesPerRoot 变化，提示需要重启并自动执行 `stop_scan` → `start_scan(新 roots, 新 config)`；
 * 4. 错误统一归一为可读文案展示，不静默吞错。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { BackgroundController } from '../hooks/useBackground';
import { readableError, startScan, stopScan, updateConfig } from '../lib/api';
import {
  draftFromConfig,
  requiresRestart,
  validateDraft,
  type ConfigDraft,
  type ConfigErrors,
  type NumericField,
  type TextField,
} from '../lib/config';
import type { ScanConfig } from '../lib/events';
import { BackgroundSettings } from './BackgroundSettings';

export interface SettingsPanelProps {
  config: ScanConfig;
  background: BackgroundController;
  onClose: () => void;
  onSaved: (config: ScanConfig) => void;
  onError: (message: string) => void;
}

interface NumericFieldSpec {
  field: NumericField;
  label: string;
  hint: string;
  restart: boolean;
}

const NUMERIC_FIELDS: ReadonlyArray<NumericFieldSpec> = [
  { field: 'pollFullIntervalSecs', label: '全量校验周期（秒）', hint: '30–86400', restart: false },
  { field: 'stabilityChecks', label: '稳定性判定次数', hint: '1–10，连续稳定才上报', restart: false },
  { field: 'batchThreshold', label: '批量阈值（条）', hint: '20–100000，超过转 batch 事件', restart: false },
  {
    field: 'hugeBatchThreshold',
    label: '超大写入阈值（条）',
    hint: '不小于批量阈值，最大 5000000',
    restart: false,
  },
  { field: 'emitWindowMs', label: '事件聚合窗口（毫秒）', hint: '100–5000', restart: false },
  {
    field: 'maxEntriesPerRoot',
    label: '单根条目上限',
    hint: '1000–5000000，超限停止建树',
    restart: true,
  },
];

export function SettingsPanel({
  config,
  background,
  onClose,
  onSaved,
  onError,
}: SettingsPanelProps) {
  const [draft, setDraft] = useState<ConfigDraft>(() => draftFromConfig(config));
  const [errors, setErrors] = useState<ConfigErrors>({});
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') closeRef.current();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  const clearError = useCallback((field: keyof ConfigDraft) => {
    setErrors((current) => {
      if (current[field] === undefined) return current;
      const next: ConfigErrors = { ...current };
      delete next[field];
      return next;
    });
  }, []);

  const updateText = useCallback(
    (field: TextField, value: string) => {
      setDraft((current) => {
        const next: ConfigDraft = { ...current };
        next[field] = value;
        return next;
      });
      clearError(field);
    },
    [clearError],
  );

  const setRoot = useCallback(
    (index: number, value: string) => {
      setDraft((current) => ({
        ...current,
        roots: current.roots.map((root, i) => (i === index ? value : root)),
      }));
      clearError('roots');
    },
    [clearError],
  );

  const addRoot = useCallback(() => {
    setDraft((current) => ({ ...current, roots: [...current.roots, ''] }));
  }, []);

  const removeRoot = useCallback(
    (index: number) => {
      setDraft((current) => {
        const roots = current.roots.filter((_, i) => i !== index);
        return { ...current, roots: roots.length > 0 ? roots : [''] };
      });
      clearError('roots');
    },
    [clearError],
  );

  // 实时提示：当前草稿保存后是否需要重启监控
  const pendingRestart = useMemo(() => {
    const result = validateDraft(draft);
    if (!result.ok || result.config === undefined) return false;
    return requiresRestart(config, result.config);
  }, [config, draft]);

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      setNotice(null);
      setSaveError(null);

      const result = validateDraft(draft);
      if (!result.ok || result.config === undefined) {
        setErrors(result.errors);
        return;
      }
      const next = result.config;
      setErrors({});
      setSaving(true);
      const restart = requiresRestart(config, next);
      try {
        await updateConfig(next);
        if (restart) {
          setNotice('配置已保存；根目录或索引上限已变更，正在重启监控…');
          await stopScan();
          if (next.roots.length > 0) {
            await startScan(next.roots, next);
          }
          setNotice('配置已保存，监控已重启');
        } else {
          setNotice('配置已保存，已热更新');
        }
        onSaved(next);
      } catch (error) {
        const message = readableError(error);
        setSaveError(message);
        onError(message);
      } finally {
        setSaving(false);
      }
    },
    [config, draft, onError, onSaved],
  );

  return (
    <div className="settings" role="dialog" aria-label="设置">
      <div className="settings__head">
        <h2 className="settings__title">设置</h2>
        <button type="button" className="btn btn--tiny" onClick={onClose} aria-label="关闭设置">
          关闭
        </button>
      </div>

      <form
        className="settings__form"
        onSubmit={(event) => {
          void handleSubmit(event);
        }}
        noValidate
      >
        <BackgroundSettings
          settings={background.settings}
          crop={background.crop}
          customImage={background.customImage}
          busy={background.busy}
          error={background.error}
          onChoice={background.setChoice}
          onBlurChange={background.setBlur}
          onTransparencyChange={background.setTransparency}
          onDimChange={background.setDim}
          onBrightnessChange={background.setBrightness}
          onSaturationChange={background.setSaturation}
          onChooseImage={(file) => {
            void background.applyImageFile(file);
          }}
          onApplyCrop={background.applyCrop}
          onRemoveImage={background.removeImage}
          onReset={background.reset}
          onClearError={background.clearError}
        />

        <fieldset className="field">
          <legend className="field__legend">
            监控根目录
            <span className="tag tag--restart">需重启生效</span>
          </legend>
          <p className="field__hint">
            UNC 形式，例如 \\server\share；尾部分隔符会被自动去掉，多个根不能相互嵌套。
          </p>
          {draft.roots.map((root, index) => (
            <div className="root-row" key={`root-${index}`}>
              <input
                className="input"
                type="text"
                spellCheck={false}
                autoComplete="off"
                value={root}
                placeholder="\\\\server\\share"
                aria-label={`根目录 ${index + 1}`}
                aria-invalid={errors.roots !== undefined}
                onChange={(event) => setRoot(index, event.target.value)}
              />
              <button
                type="button"
                className="btn btn--tiny"
                onClick={() => removeRoot(index)}
                aria-label={`删除根目录 ${index + 1}`}
              >
                删除
              </button>
            </div>
          ))}
          <button type="button" className="btn btn--tiny" onClick={addRoot}>
            添加根目录
          </button>
          {errors.roots !== undefined ? (
            <p className="field__error" role="alert">
              {errors.roots}
            </p>
          ) : null}
        </fieldset>

        <div className="settings__grid">
          {NUMERIC_FIELDS.map(({ field, label, hint, restart }) => (
            <label className="field" key={field} htmlFor={`field-${field}`}>
              <span className="field__label">
                {label}
                {restart ? <span className="tag tag--restart">需重启生效</span> : null}
              </span>
              <input
                id={`field-${field}`}
                className="input"
                type="text"
                inputMode="numeric"
                value={draft[field]}
                aria-invalid={errors[field] !== undefined}
                aria-describedby={`hint-${field}`}
                onChange={(event) => updateText(field, event.target.value)}
              />
              <span className="field__hint" id={`hint-${field}`}>
                {hint}
              </span>
              {errors[field] !== undefined ? (
                <span className="field__error" role="alert">
                  {errors[field]}
                </span>
              ) : null}
            </label>
          ))}

          <label className="field" htmlFor="field-offlineBackoff">
            <span className="field__label">离线退避序列（秒）</span>
            <input
              id="field-offlineBackoff"
              className="input"
              type="text"
              inputMode="numeric"
              value={draft.offlineBackoff}
              placeholder="5,10,20,40,60"
              aria-invalid={errors.offlineBackoff !== undefined}
              aria-describedby="hint-offlineBackoff"
              onChange={(event) => updateText('offlineBackoff', event.target.value)}
            />
            <span className="field__hint" id="hint-offlineBackoff">
              逗号分隔、非递减，每项 1–3600
            </span>
            {errors.offlineBackoff !== undefined ? (
              <span className="field__error" role="alert">
                {errors.offlineBackoff}
              </span>
            ) : null}
          </label>
        </div>

        {pendingRestart ? (
          <p className="feedback feedback--hint" role="status">
            保存后将自动重启监控（stop_scan → start_scan）以应用根目录 / 索引上限变更。
          </p>
        ) : null}
        {saveError !== null ? (
          <p className="feedback feedback--error" role="alert">
            保存失败：{saveError}
          </p>
        ) : null}
        {notice !== null ? (
          <p className="feedback feedback--ok" role="status">
            {notice}
          </p>
        ) : null}

        <div className="settings__actions">
          <button type="button" className="btn" onClick={onClose} disabled={saving}>
            取消
          </button>
          <button type="submit" className="btn btn--primary" disabled={saving}>
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </form>
    </div>
  );
}
