/** 离线横幅：常驻在状态条下方，不用 toast，避免用户错过。 */
import { WifiOffIcon } from './icons';

export function OfflineBanner({ detail }: { detail: string | null }) {
  const message = detail !== null && detail.trim() !== '' ? detail : '正在按退避间隔自动重试';
  return (
    <p className="offline-banner" role="alert">
      <WifiOffIcon size={13} />
      <span className="offline-banner__text">共享离线：{message}</span>
    </p>
  );
}
