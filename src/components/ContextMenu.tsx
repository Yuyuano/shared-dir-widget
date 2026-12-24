/**
 * 文件操作右键菜单：打开/运行、在资源管理器中显示、复制路径、复制相对路径，
 * 以及“按扩展名忽略”这类快捷排除规则。
 *
 * 所有路径操作都走 `open_path`（后端校验），菜单本身不拼 shell 命令，也不写配置：
 * “忽略此扩展名”只是把规则文本回传给 App，由用户在设置里确认后保存。
 */
import { useEffect, useRef } from 'react';
import { openPath, readableError } from '../lib/api';
import { copyText } from '../lib/format';
import { CopyIcon, FolderIcon, OpenIcon, WarningIcon } from './icons';

export interface ContextTarget {
  path: string;
  name: string;
  isDir: boolean;
}

export interface ContextMenuState extends ContextTarget {
  x: number;
  y: number;
}

export interface ContextMenuProps {
  target: ContextMenuState;
  onClose: () => void;
  onError: (message: string) => void;
  /** 把某条排除规则写入草稿（由 App 决定何时保存）。 */
  onSuggestExclude?: (pattern: string) => void;
}

/** 从文件名取扩展名规则；没有扩展名时返回 null。 */
export function excludePatternFor(name: string): string | null {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return null;
  const extension = name.slice(dot + 1);
  // 只接受字母数字扩展名，避免把奇怪字符写进 glob。
  if (!/^[A-Za-z0-9]{1,12}$/.test(extension)) return null;
  return `*.${extension.toLowerCase()}`;
}

export function ContextMenu({ target, onClose, onError, onSuggestExclude }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const suggestion = target.isDir ? null : excludePatternFor(target.name);

  useEffect(() => {
    const closeOnOutside = (event: MouseEvent) => {
      if (menuRef.current?.contains(event.target as Node)) return;
      onClose();
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('mousedown', closeOnOutside);
    window.addEventListener('keydown', closeOnEscape);
    window.addEventListener('blur', onClose);
    return () => {
      window.removeEventListener('mousedown', closeOnOutside);
      window.removeEventListener('keydown', closeOnEscape);
      window.removeEventListener('blur', onClose);
    };
  }, [onClose]);

  const runAction = async (action: 'open' | 'run' | 'reveal'): Promise<void> => {
    onClose();
    try {
      await openPath(target.path, action);
    } catch (error) {
      onError(readableError(error));
    }
  };

  const copy = async (text: string): Promise<void> => {
    const ok = await copyText(text);
    onClose();
    if (!ok) onError('复制失败');
  };

  const relative = (): string => {
    // 以最后一个分隔符为界，给出“目录\文件名”里最常用的一段。
    const index = Math.max(target.path.lastIndexOf('\\'), target.path.lastIndexOf('/'));
    return index >= 0 ? target.path.slice(index + 1) : target.path;
  };

  const left = Math.max(8, Math.min(target.x, window.innerWidth - 232));
  const top = Math.max(8, Math.min(target.y, window.innerHeight - 208));

  return (
    <div
      ref={menuRef}
      className="context-menu"
      style={{ left, top }}
      role="menu"
      aria-label={`${target.name} 的文件操作`}
      onContextMenu={(event) => event.preventDefault()}
    >
      <button
        type="button"
        className="context-menu__item"
        role="menuitem"
        onClick={() => {
          void runAction(target.isDir ? 'open' : 'run');
        }}
      >
        {target.isDir ? <FolderIcon size={14} /> : <OpenIcon size={14} />}
        <span>{target.isDir ? '在资源管理器中打开' : '打开 / 运行'}</span>
      </button>
      <button
        type="button"
        className="context-menu__item"
        role="menuitem"
        onClick={() => {
          void runAction('reveal');
        }}
      >
        <FolderIcon size={14} />
        <span>在资源管理器中显示</span>
      </button>
      <div className="context-menu__separator" role="separator" />
      <button
        type="button"
        className="context-menu__item"
        role="menuitem"
        onClick={() => {
          void copy(target.path);
        }}
      >
        <CopyIcon size={14} />
        <span>复制完整路径</span>
      </button>
      <button
        type="button"
        className="context-menu__item"
        role="menuitem"
        onClick={() => {
          void copy(relative());
        }}
      >
        <CopyIcon size={14} />
        <span>复制名称</span>
      </button>
      {suggestion !== null && onSuggestExclude !== undefined ? (
        <>
          <div className="context-menu__separator" role="separator" />
          <button
            type="button"
            className="context-menu__item"
            role="menuitem"
            onClick={() => {
              onSuggestExclude(suggestion);
              onClose();
            }}
          >
            <WarningIcon size={14} />
            <span>忽略此类文件（{suggestion}）</span>
          </button>
        </>
      ) : null}
    </div>
  );
}
