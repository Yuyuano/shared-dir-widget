/**
 * 窗口是否处于激活（前台）状态。
 *
 * 用途：Windows 11 的系统背板（Acrylic/Mica）在窗口失去激活时会退化成纯色，
 * 常驻挂件又极少持有焦点。与其让它在“有模糊 / 一片死灰”之间跳变，不如显式
 * 分两种材质：激活态用低不透明度（透出亚克力），失焦态用接近不透明的中性面。
 *
 * 只监听窗口级 focus/blur（WebView2 在窗口激活变化时会触发），不引入额外 IPC。
 */
import { useEffect, useState } from 'react';

export function useWindowFocus(): boolean {
  // 先假设激活：启动瞬间 WebView 尚未拿到焦点事件，避免首帧就闪成失焦材质
  const [active, setActive] = useState(true);

  useEffect(() => {
    const handleFocus = (): void => setActive(true);
    const handleBlur = (): void => setActive(false);

    // 不在挂载时用 document.hasFocus() 覆盖初值：WebView2 首帧常还没拿到焦点，
    // 那会让窗口先闪一下失焦材质。真实激活变化由 focus / blur 事件驱动。
    window.addEventListener('focus', handleFocus);
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('blur', handleBlur);
    };
  }, []);

  return active;
}
