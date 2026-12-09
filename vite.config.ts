import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Tauri 开发时固定端口 1420（见 src-tauri/tauri.conf.json 的 devUrl），
// 产物输出到 ../dist，由 Tauri 的 frontendDist 读取。
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  envPrefix: ['VITE_', 'TAURI_'],
  server: {
    port: 1420,
    strictPort: true,
    host: false,
    watch: {
      // Rust 侧由 tauri CLI 自己热重启，Vite 不要监听
      ignored: ['**/src-tauri/**'],
    },
  },
  build: {
    // Windows WebView2（Chromium）目标，与 Tauri v2 推荐值一致
    target: 'chrome105',
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
  },
  test: {
    environment: 'jsdom',
    globals: false,
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
    restoreMocks: true,
    clearMocks: true,
  },
});
