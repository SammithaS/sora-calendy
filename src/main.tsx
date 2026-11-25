import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';
import { boot } from './state';

boot().finally(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});

// Installable web app: register the service worker in production builds
// (not inside the Tauri or Electron desktop shells, which serve the files themselves).
const desktopShell = '__TAURI_INTERNALS__' in window || /Electron\//.test(navigator.userAgent);
if ('serviceWorker' in navigator && import.meta.env.PROD && !desktopShell) {
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}
