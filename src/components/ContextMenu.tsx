/** 文件操作右键菜单：打开/运行、在资源管理器中显示、复制路径。 */
import { useEffect, useRef } from 'react';
import { openPath, readableError } from '../lib/api';
import { copyText } from '../lib/format';
import { CopyIcon, FolderIcon, OpenIcon } from './icons';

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
}

export function ContextMenu({ target, onClose, onError }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);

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

  const copyPath = async (): Promise<void> => {
    const ok = await copyText(target.path);
    onClose();
    if (!ok) onError('复制路径失败');
  };

  const left = Math.max(8, Math.min(target.x, window.innerWidth - 212));
  const top = Math.max(8, Math.min(target.y, window.innerHeight - 148));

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
          void copyPath();
        }}
      >
        <CopyIcon size={14} />
        <span>复制路径</span>
      </button>
    </div>
  );
}
