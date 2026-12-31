import { createHash } from 'node:crypto'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { viteSingleFile } from 'vite-plugin-singlefile'

export default defineConfig({
  base: './',
  publicDir: false,
  plugins: [
    react(),
    viteSingleFile(),
    {
      name: 'desktop-content-policy',
      apply: 'build',
      enforce: 'post',
      generateBundle: {
        order: 'post',
        handler(_options, bundle) {
          const page = bundle['index.html']
          if (page?.type !== 'asset') this.error('Missing desktop entry page')
          const html = typeof page.source === 'string' ? page.source : Buffer.from(page.source).toString('utf8')
          const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
          if (scripts.length !== 1 || !scripts[0][1] || !html.includes("script-src 'unsafe-inline'")) {
            this.error('Expected one embedded desktop script')
          }
          // WebView2 normalizes newlines when applying the script hash.
          const digest = createHash('sha256').update(scripts[0][1].replace(/\r\n?/g, '\n')).digest('base64')
          page.source = html.replace("script-src 'unsafe-inline'", "script-src 'sha256-" + digest + "'; script-src-attr 'none'")
        },
      },
    },
  ],
  build: {
    target: 'es2022',
    outDir: '.build/ui',
    sourcemap: false,
    rolldownOptions: {
      output: { minify: { compress: { dropConsole: true, dropDebugger: true } } },
    },
  },
})
