import { contextBridge, ipcRenderer } from 'electron';

/** The area picker can receive the picture to choose from and report what was chosen: nothing else. */
contextBridge.exposeInMainWorld('region', {
  onImage: (cb: (dataUrl: string) => void) => ipcRenderer.on('region:image', (_e, dataUrl: string) => cb(dataUrl)),
  /** The chosen area in the window's units, `whole` for the whole screen, or null to cancel. */
  done: (choice: { x: number; y: number; w: number; h: number; vw: number; vh: number } | { whole: true } | null) => ipcRenderer.send('region:done', choice),
});
