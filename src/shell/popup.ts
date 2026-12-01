import { contextBridge, ipcRenderer } from 'electron';

/** The tray menu and the notification can only say which item was picked. */
contextBridge.exposeInMainWorld('popup', {
  act: (action: string) => ipcRenderer.send('popup:action', action),
});
