const { contextBridge, ipcRenderer } = require('electron');
// Only in the page this was written for: should the window ever end up on
// another page, that page gets nothing (see local-window.js).
if (location.protocol === 'file:' && location.pathname.endsWith('/profile-dialog.html')) contextBridge.exposeInMainWorld('profileDialog', {
  submit: (name) => ipcRenderer.send('profile:new-name', name),
  cancel: () => window.close(),
});
