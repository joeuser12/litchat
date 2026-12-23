const { contextBridge, ipcRenderer } = require('electron');

// Only in the page this was written for: should the window ever end up on
// another page, that page gets nothing (see local-window.js).
if (location.protocol === 'file:' && location.pathname.endsWith('/rooms.html')) contextBridge.exposeInMainWorld('roomsAPI', {
  // Fetch the live room list from the chat window
  getRooms: ()           => ipcRenderer.invoke('rooms:list'),
  // Join a room in the chat window
  joinRoom: (jid)        => ipcRenderer.send('rooms:join', jid),
  // Favourites / settings
  getFavourites: ()      => ipcRenderer.invoke('rooms:getFavourites'),
  setFavourite:    (jid, name, val) => ipcRenderer.invoke('rooms:setFavourite',    jid, name, val),
  setAutoJoin:     (jid, val)       => ipcRenderer.invoke('rooms:setAutoJoin',     jid, val),
  setNotifyJoin:   (jid, val)       => ipcRenderer.invoke('rooms:setNotifyJoin',   jid, val),
  setNotifyMessage:(jid, val)       => ipcRenderer.invoke('rooms:setNotifyMessage', jid, val),
});
