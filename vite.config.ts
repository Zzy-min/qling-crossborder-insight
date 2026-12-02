import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'

export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    // ⚠ 这个值只是**警告阈值**，超了构建仍然 exit 0。
    //
    // 真正的门禁在 scripts/check-bundle.mjs，由 npm run build 调用。
    // 之前的注释写着"超过则构建失败"——是错的，而且这种错误很危险：
    // 主 chunk 涨到 314 kB 超过 290 时构建照样通过，谁也没发现门禁从没生效过。
    //
    // 这里保留 290 是为了让 vite 在构建日志里照常提示，不是判据。
    chunkSizeWarningLimit: 290,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined
          // React 运行时：框架代码极少变更，单独成块以获得长期缓存。
          if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'react-vendor'
          // 本地优先存储层：仅在需要时才加载。
          if (/[\\/]node_modules[\\/]dexie[\\/]/.test(id)) return 'dexie-vendor'
          // 校验层：体积可观且与 UI 生命周期无关。
          if (/[\\/]node_modules[\\/]zod[\\/]/.test(id)) return 'zod-vendor'
          return 'vendor'
        },
      },
    },
  },
  test: {
    exclude: ['**/node_modules/**', 'dist/**', 'release/**', 'release-verify/**', 'server/**', 'tests/e2e/**', 'artifacts/**'],
  },
})
