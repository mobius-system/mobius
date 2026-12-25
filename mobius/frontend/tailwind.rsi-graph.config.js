// Tailwind scope for the standalone RSI progress graph bundle (vite.rsi-graph.config.ts).
// 只扫描共享画布与 RSI 入口, iframe 里用到的工具类才生成; 主题扩展项与 tailwind.config.js 保持一致.
// Scans only the shared canvas and the RSI entry so the iframe CSS stays small; theme extensions
// mirror tailwind.config.js.
export default {
  content: [
    './src/components/research-graph-canvas.tsx',
    './src/rsi-graph/**/*.tsx',
  ],
  darkMode: ['class', 'dark'],
  theme: {
    extend: {
      colors: {
        bg: {
          dark: { 0: '#0B0F17', 1: '#111827', 2: '#1F2937', 3: '#374151' },
          light: { 0: '#FFFFFF', 1: '#F9FAFB', 2: '#F3F4F6', 3: '#E5E7EB' },
          0: '#0B0F17',
          1: '#111827',
          2: '#1F2937',
          3: '#374151',
        },
        accent: { DEFAULT: '#3B82F6', hover: '#2563EB', light: '#1D4ED8' },
      },
      fontFamily: {
        sans: ['Inter', 'Noto Sans SC', 'PingFang SC', 'Microsoft YaHei', 'sans-serif'],
        mono: ['JetBrains Mono', 'Cascadia Code', 'Fira Code', 'Noto Sans SC', 'monospace'],
      },
    },
  },
  plugins: [],
}
