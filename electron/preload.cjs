// The only bridge between the web page and the desktop shell: Google sign-in.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('soraDesktop', {
  googleToken: (cfg) => ipcRenderer.invoke('google-token', cfg),
  googleSignOut: () => ipcRenderer.invoke('google-signout'),
});
