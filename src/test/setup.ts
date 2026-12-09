/** Vitest 全局设置：jest-dom 断言 + 每个用例后清理 DOM。 */
import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// React 19 的 act() 需要显式声明测试环境，否则测试内直接调用 act 会告警
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  cleanup();
});
