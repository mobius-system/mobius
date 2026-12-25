/*
 * vite.rsi-graph.config.ts — Vite lib build for the standalone RSI progress graph bundle.
 *
 * Output: <MOBIUS_FRONTEND_OUT_DIR>/rsi-graph/{rsi-graph.js, style.css} (IIFE, self-contained,
 * no hashed /assets/ chunks) next to the index.html copied from public/rsi-graph/. The backend
 * serves that directory at /extension/_ext/rsi-graph/ (routes/ext.ts), which only-guest mode users
 * are allowed to load; the SPA root and /assets/ are gated there.
 *
 * Invoked by scripts/build-frontend.mjs right after the main SPA build, or alone via
 * `npm run build:rsi-graph`. emptyOutDir stays false on purpose: the main build has already copied
 * index.html into the same directory.
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const here = (relative: string) => fileURLToPath(new URL(relative, import.meta.url))
const frontendRoot = path.dirname(here('package.json'))
// 与 vite.config.ts 的 buildOutDir 同口径 (start_product.py 传入相对 frontend 的 staging 路径)
// Same base as buildOutDir in vite.config.ts (start_product.py passes a staging path relative to frontend/)
const outDir = process.env.MOBIUS_FRONTEND_OUT_DIR || '../public'

export default defineConfig({
  root: frontendRoot,
  plugins: [react()],
  // lib 模式默认保留 process.env.NODE_ENV (交给库的使用方决定), 但这里是直接跑在浏览器里的 IIFE,
  // 必须静态替换成 "production", 否则 react/xyflow 里的 process 引用直接抛 process is not defined
  // Lib mode keeps process.env.NODE_ENV for library consumers; this IIFE runs straight in the browser,
  // so replace it statically or react/xyflow throw "process is not defined"
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  // PostCSS 走根目录 postcss.config.js (tailwindcss + autoprefixer); Tailwind 的扫描范围由
  // rsi-graph.css 顶部的 @config 指令切到 tailwind.rsi-graph.config.js
  // PostCSS comes from the root postcss.config.js; the @config directive at the top of
  // rsi-graph.css switches the Tailwind scope to tailwind.rsi-graph.config.js
  build: {
    outDir: path.resolve(frontendRoot, outDir, 'rsi-graph'),
    emptyOutDir: false,
    copyPublicDir: false,
    cssCodeSplit: false,
    sourcemap: false,
    minify: 'esbuild',
    lib: {
      entry: here('src/rsi-graph/main.tsx'),
      formats: ['iife'],
      name: 'MobiusRsiGraph',
      fileName: () => 'rsi-graph.js',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
        // lib 模式把 CSS 当 asset 发射; 平铺成 rsi-graph/style.css 与 index.html 的引用对齐
        // Lib mode emits CSS as an asset; keep it flat as rsi-graph/style.css to match index.html
        assetFileNames: '[name][extname]',
      },
    },
  },
})
