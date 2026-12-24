/**
 * 批量变更：紧凑汇总行，默认折叠，展开只渲染样本前 20 条。
 *
 * 展开时按顶层目录分组，让“1 万个文件分布在几个目录”这种信息一眼可见；
 * 分组只基于样本（后端只发 20 条），因此明确标注为“样本分布”。
 */
import { memo, useMemo, useState } from 'react';
import { formatClock, formatCount, formatSize } from '../lib/format';
import type { BatchSummary } from '../lib/reducer';
import { ChevronDownIcon, ChevronRightIcon, FolderIcon, FileIcon } from './icons';

export interface BatchCardProps {
  batch: BatchSummary;
  receivedAt: number;
}

export const BatchCard = memo(function BatchCard({ batch, receivedAt }: BatchCardProps) {
  const [expanded, setExpanded] = useState(false);
  // 后端 sample 最多 20 条，这里再截一次，避免契约漂移导致 DOM 膨胀
  const sample = batch.sample.slice(0, 20);
  const remaining = Math.max(0, batch.count - sample.length);
  const title = batch.huge ? '大规模写入' : '批量变更';

  /** 样本按“所在目录”聚合，用于给出分布概览。 */
  const groups = useMemo(() => {
    const map = new Map<string, number>();
    for (const file of sample) {
      const index = Math.max(file.path.lastIndexOf(String.fromCharCode(92)), file.path.lastIndexOf('/'));
      const parent = index >= 0 ? file.path.slice(0, index) : file.path;
      map.set(parent, (map.get(parent) ?? 0) + 1);
    }
    return [...map.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  }, [sample]);

  return (
    <article
      className={`batch-card${batch.huge ? ' batch-card--huge' : ''}`}
      aria-label={`${title} ${formatCount(batch.count)} 项`}
    >
      <button
        type="button"
        className="batch-card__head"
        onClick={() => setExpanded((value) => !value)}
        aria-expanded={expanded}
        aria-label={expanded ? '收起样本' : '展开样本'}
      >
        <span className="batch-card__chevron" aria-hidden="true">
          {expanded ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
        </span>
        <span className={`badge ${batch.huge ? 'badge--huge' : 'badge--batch'}`}>{title}</span>
        <span className="batch-card__count">{formatCount(batch.count)} 项</span>
        <span className="batch-card__spacer" />
        <time className="batch-card__time" dateTime={new Date(receivedAt).toISOString()}>
          {formatClock(receivedAt)}
        </time>
      </button>
      {expanded ? (
        <div className="batch-card__body">
          <ul className="batch-card__list">
            {sample.map((file, index) => (
              <li className="batch-card__item" key={`${file.path}#${index}`}>
                <span className="batch-card__icon" aria-hidden="true">
                  {file.isDir ? <FolderIcon size={11} /> : <FileIcon size={11} />}
                </span>
                <span className="batch-card__path" title={file.path}>
                  {file.path}
                </span>
                <span className="batch-card__size">{file.isDir ? '文件夹' : formatSize(file.size)}</span>
              </li>
            ))}
          </ul>
          {groups.length > 1 ? (
            <div className="batch-card__groups">
              <span className="batch-card__groups-label">样本分布</span>
              <ul>
                {groups.map(([parent, count]) => (
                  <li key={parent} title={parent}>
                    <span className="batch-card__group-count">{count}</span>
                    <span className="batch-card__group-path">{parent}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {remaining > 0 ? (
            <p className="batch-card__more">还有 {formatCount(remaining)} 项未展示</p>
          ) : null}
        </div>
      ) : (
        <p className="batch-card__hint">
          共 {formatCount(batch.count)} 项变更，样本 {sample.length} 条
        </p>
      )}
    </article>
  );
});
