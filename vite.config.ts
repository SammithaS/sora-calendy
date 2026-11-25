import { defineConfig, loadEnv, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig(({ command, mode, isPreview }) => {
  const env = loadEnv(mode, process.cwd(), 'GEMINI_');
  const key = command === 'serve' && !isPreview ? env.GEMINI_API_KEY : '';
  const model = key ? env.GEMINI_MODEL || 'gemini-3.5-flash-lite' : '';
  const proxy: Record<string, ProxyOptions> = {};
  if (key && /^gemini-[a-z0-9.-]+$/.test(model)) {
    const escapedModel = model.replaceAll('.', '\\.');
    const endpoint = `/api/local-gemini/v1beta/models/${escapedModel}:generateContent`;
    proxy[`^${endpoint}$`] = {
      target: 'https://generativelanguage.googleapis.com',
      changeOrigin: true,
      rewrite: (path) => path.slice('/api/local-gemini'.length),
      bypass: (req) => {
        const host = req.headers.host ?? '';
        if (req.method !== 'POST' || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')
          || !/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(host)
          || req.headers.origin !== `http://${host}`) return false;
      },
      configure: (upstream) => {
        upstream.on('proxyReq', (req) => {
          req.removeHeader('cookie');
          req.removeHeader('authorization');
          req.setHeader('x-goog-api-key', key);
        });
      },
    };
  }
  const headers = { 'Cross-Origin-Opener-Policy': 'same-origin-allow-popups' };
  return {
    plugins: [react(), tailwindcss()],
    define: { 'import.meta.env.SORA_LOCAL_GEMINI_MODEL': JSON.stringify(Object.keys(proxy).length ? model : '') },
    server: { port: 5173, strictPort: true, proxy, headers },
    preview: { headers },
    base: './',
    test: {
      environment: 'node',
      include: ['tests/**/*.test.ts'],
    },
  };
});
