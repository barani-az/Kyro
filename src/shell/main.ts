import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, safeStorage, screen, session, shell, systemPreferences, Tray } from 'electron';
import { log } from '../core/log.js';
import { privateDir } from '../core/private.js';
import type { UiToCore } from '../core/session.js';
import { createApp, type App } from '../server/app.js';
import { recordDemo } from './demo.js';
import { parseEnv } from './env.js';
import { defaultHotkeys, hotkeyLabel as labelOf, registerHotkey } from './hotkey.js';
import { cropRect } from './region.js';

/**
 * Tray app: a global hotkey opens a small chat window; typing a request creates the ticket
 * (asking only for what is missing). The core runs in this process for now; the plan moves it
 * into a utility process.
 */
const MAC = process.platform === 'darwin';
const SMOKE = process.env.SMOKE === '1';
const DEMO = process.env.DEMO === '1';
// "Glass" = the system blurs what is behind the window: acrylic on Windows 11 (build 22621+), vibrancy on a
// Mac. Otherwise it is a transparent window with a CSS shadow, which needs 16px of padding.
// Windows rounds an acrylic window only slightly, so the design's round corners need the transparent window:
// that is the default there, and GLASS=1 brings the blur back.
// The demo recorder and the smoke test capture the page, which can't see the Mac's blur, so they use the fallback there.
const ACRYLIC = process.platform === 'win32' && Number(process.getSystemVersion().split('.')[2]) >= 22621;
const GLASS = ((ACRYLIC && process.env.GLASS === '1') || (MAC && !DEMO && !SMOKE)) && process.env.NO_GLASS !== '1';
const PAD = GLASS ? 0 : 16;
const WIDTH = 560 + 2 * PAD;
const MIN_HEIGHT = (GLASS ? 70 : 72) + 2 * PAD; // just the input bar (plus its hairline when there is no glass)
const MAX_HEIGHT = 700;
const HOTKEYS = defaultHotkeys(process.platform, process.env.HOTKEY);
const DEMO_HEIGHT = 600; // fixed while recording, so every captured frame is the same size

const dataDir = app.isPackaged ? app.getPath('userData') : path.join(app.getAppPath(), 'data');
privateDir(dataDir);
const ICONS = path.join(app.getAppPath(), 'assets', 'icons'); // made from kyro.svg and kyro-mark.svg
const APP_ICON = path.join(ICONS, 'kyro.png');

// ---- settings: what the tray menu, the connections screen and the theme button change ----
const settingsFile = path.join(dataDir, 'settings.json');
const settings: { autoCreate: boolean; theme?: 'light' | 'dark' } = { autoCreate: false, ...readJson(settingsFile) }; // writing without asking is opt-in
function readJson(file: string): Record<string, unknown> {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}
const saveSettings = () => fs.writeFileSync(settingsFile, JSON.stringify(settings));

// ---- secrets stay in a git-ignored .env, never in the repo or on a command line ----
function loadEnv(): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env };
  for (const dir of [app.getAppPath(), dataDir]) {
    try {
      Object.assign(merged, parseEnv(fs.readFileSync(path.join(dir, '.env'), 'utf8')));
    } catch {
      /* no .env here */
    }
  }
  return merged;
}

let core: App | undefined;
let win: BrowserWindow | undefined;
let tray: Tray | undefined;
let hotkeyLabel = 'not registered';

function createWindow() {
  win = new BrowserWindow({
    width: WIDTH,
    height: MIN_HEIGHT,
    useContentSize: true,
    show: false,
    frame: false,
    // Glass: the system draws the blur, corners and shadow. Otherwise the page draws its own corners and shadow.
    transparent: !GLASS,
    hasShadow: GLASS,
    ...(GLASS && MAC ? { vibrancy: 'popover' as const, visualEffectState: 'active' as const, backgroundColor: '#00000000', roundedCorners: true } : {}),
    ...(GLASS && !MAC ? { backgroundMaterial: 'acrylic' as const, backgroundColor: '#00000000', roundedCorners: true } : {}),
    resizable: GLASS && !MAC, // Windows: the native shadow and corners need a resizable frame; user resizing is blocked below
    maximizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    icon: APP_ICON, // Windows: shown in Alt+Tab
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (MAC) {
    // Like Spotlight: over full-screen apps and on every desktop (Space), above normal windows.
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.setAlwaysOnTop(true, 'floating');
  }
  win.on('will-resize', (e) => e.preventDefault()); // only the page decides the height
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { glass: GLASS ? '1' : '0' } });
  // Links (e.g. the created issue) open in the default browser; the app window never navigates.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.on('blur', () => {
    if (!SMOKE && win && !win.webContents.isDevToolsOpened()) {
      log('window', 'hidden (clicked elsewhere)');
      win.hide();
    }
  });
  return win;
}

// How tall the window may grow: down to a small margin above the bottom of the work area (the taskbar).
let availableHeight = MAX_HEIGHT;

function placeWindow() {
  if (!win) return;
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const y = workArea.y + Math.round(workArea.height * 0.12);
  win.setPosition(workArea.x + Math.round((workArea.width - WIDTH) / 2), y);
  availableHeight = Math.max(MIN_HEIGHT, workArea.y + workArea.height - y - 12);
  win.webContents.send('assistant:avail', Math.min(MAX_HEIGHT, availableHeight));
}

/** Hide the window. On a Mac, also hand the keyboard back to the app that was in front (Windows does that itself). */
function hideWindow() {
  win?.hide();
  if (MAC) app.hide();
}

function showWindow() {
  if (!win) return;
  log('window', 'shown');
  placeWindow();
  win.show();
  if (MAC) app.focus({ steal: true }); // a menu-bar app must make itself active to get the keyboard
  win.focus();
  win.webContents.send('assistant:focus');
}

function toggleWindow() {
  if (win?.isVisible() && win.isFocused()) hideWindow();
  else showWindow();
}

function setAutoCreate(on: boolean) {
  settings.autoCreate = on;
  log('tray', `Create tickets without asking: ${on ? 'on' : 'off'}`);
  saveSettings();
  return settings.autoCreate;
}

// The tray menu and the notification are small pages of our own, so they match the window.
let popup: BrowserWindow | undefined;
let popupKind: 'menu' | 'toast' | undefined;
let popupTimer: NodeJS.Timeout | undefined;
let menuClosedAt = 0;
function showPopup(kind: 'menu' | 'toast', data: Record<string, string>) {
  closePopup();
  const size = kind === 'menu' ? { width: 266, height: 222 } : { width: 352, height: 92 };
  // On a Mac the menu drops from the menu-bar icon, like any menu-bar app's; elsewhere it opens at the pointer.
  const icon = kind === 'menu' && MAC && tray ? tray.getBounds() : undefined;
  const point = icon ? { x: icon.x, y: icon.y + icon.height } : screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(point).workArea;
  const at = kind === 'menu' ? point : { x: display.x + display.width, y: display.y + display.height };
  const clampX = (v: number) => Math.round(Math.max(display.x, Math.min(v, display.x + display.width - size.width)));
  // The page has 8px of padding, so -8 lines the menu's edge up with the icon's.
  const x = clampX(icon ? icon.x - 8 : at.x - size.width);
  // Above the pointer where the tray is at the bottom, below it where it is at the top.
  const y = Math.round(icon ? point.y : at.y - size.height >= display.y ? Math.min(at.y - size.height, display.y + display.height - size.height) : at.y);
  popupKind = kind;
  popup = new BrowserWindow({
    ...size,
    x,
    y,
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    show: false,
    focusable: kind === 'menu',
    webPreferences: { preload: path.join(__dirname, 'popup.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  const mine = popup;
  mine.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mine.webContents.on('will-navigate', (e) => e.preventDefault());
  mine.once('ready-to-show', () => (kind === 'menu' ? mine.show() : mine.showInactive()));
  mine.on('blur', () => popup === mine && closePopup());
  void mine.loadFile(path.join(__dirname, 'renderer', 'popup.html'), { query: { kind, ...data } });
  if (kind === 'toast') popupTimer = setTimeout(closePopup, 6000);
}
function closePopup() {
  clearTimeout(popupTimer);
  const old = popup;
  popup = undefined;
  if (old && !old.isDestroyed()) {
    if (popupKind === 'menu') menuClosedAt = Date.now();
    old.destroy();
  }
}
/** The tray menu: a click on the icon opens it, and a second click closes it again. */
function toggleMenu() {
  if (popup && popupKind === 'menu') return closePopup();
  if (Date.now() - menuClosedAt < 300) return; // this same click already closed it, by taking the focus away
  showPopup('menu', { hotkey: hotkeyLabel, auto: settings.autoCreate ? '1' : '0', mod: MAC ? '⌘' : 'Ctrl+' });
}
function onPopup(action: string) {
  closePopup();
  const run = (js: string) => void win?.webContents.executeJavaScript(js);
  if (action === 'open') showWindow();
  else if (action === 'history') (showWindow(), run('window.openHistory && window.openHistory()'));
  else if (action === 'connect') (log('tray', 'Connect…'), showWindow(), run('window.runCommand && window.runCommand("/connect")'));
  else if (action === 'auto') setAutoCreate(!settings.autoCreate);
  else if (action === 'quit') (log('tray', 'Quit'), app.quit());
}

function buildTray() {
  // The Kyro key. On a Mac, "Template" in the file name makes macOS recolour it for light and dark menu bars,
  // and the @2x file is used on Retina screens. On Windows, the .ico holds sizes for each display scaling.
  tray = new Tray(nativeImage.createFromPath(path.join(ICONS, MAC ? 'trayTemplate.png' : 'tray.ico')));
  tray.setToolTip(`Kyro (${hotkeyLabel})`);
  // Mac: clicking the menu-bar icon only opens the menu; "Open Kyro" in it opens the window.
  // Windows: a left click opens the window and a right click opens the menu, as tray apps do there.
  tray.on('click', MAC ? toggleMenu : toggleWindow);
  tray.on('right-click', toggleMenu);
}

/**
 * One screenshot of the display the window is on, as a JPEG data URL no wider than 1600px. Only the
 * "Take a screenshot" button calls this, after the assistant has asked and the user has said yes.
 * Nothing is written to disk; the image lives in memory until it is sent or discarded.
 */
/**
 * Show the frozen screenshot full screen and let the user drag over the part to attach. Resolves with
 * that part, the whole picture (Enter), or 'cancelled' (Esc, a right click, or the window closing).
 * The full picture stays in memory here; only the chosen part is returned.
 */
function chooseArea(display: Electron.Display, full: Electron.NativeImage): Promise<Electron.NativeImage | 'cancelled'> {
  return new Promise((resolve) => {
    const picker = new BrowserWindow({
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height,
      frame: false,
      backgroundColor: '#000000',
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      show: false,
      webPreferences: { preload: path.join(__dirname, 'region.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    picker.setAlwaysOnTop(true, 'screen-saver');
    if (MAC) picker.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    picker.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    picker.webContents.on('will-navigate', (e) => e.preventDefault());

    let settled = false;
    const settle = (result: Electron.NativeImage | 'cancelled') => {
      if (settled) return;
      settled = true;
      ipcMain.removeListener('region:done', onDone);
      if (!picker.isDestroyed()) picker.destroy();
      resolve(result);
    };
    const onDone = (e: Electron.IpcMainEvent, choice: unknown) => {
      if (e.sender !== picker.webContents) return;
      const c = choice as { whole?: boolean; x?: number; y?: number; w?: number; h?: number; vw?: number; vh?: number } | null;
      if (c && c.whole === true) return settle(full);
      if (!c || typeof c !== 'object') return settle('cancelled');
      const crop = cropRect({ x: Number(c.x), y: Number(c.y), w: Number(c.w), h: Number(c.h) }, { width: Number(c.vw), height: Number(c.vh) }, full.getSize());
      if (!crop) return settle('cancelled');
      log('window', `screenshot area chosen: ${crop.width}x${crop.height}`);
      settle(full.crop(crop));
    };
    ipcMain.on('region:done', onDone);
    picker.on('closed', () => settle('cancelled'));
    picker.webContents.once('did-finish-load', () => {
      // A light copy to draw; the full-quality picture never leaves this process.
      picker.webContents.send('region:image', `data:image/jpeg;base64,${full.toJPEG(85).toString('base64')}`);
      picker.show();
      picker.focus();
    });
    void picker.loadFile(path.join(__dirname, 'renderer', 'region.html'));
  });
}

async function captureScreen(): Promise<string | { error: string } | { cancelled: true } | null> {
  if (!win) return null;
  if (MAC && systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
    // Asking once makes macOS list the app (and prompt the first time); the permission applies after a restart.
    await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => undefined);
    log('window', 'screenshot needs the Screen Recording permission');
    return {
      error:
        'macOS needs your permission first: System Settings > Privacy & Security > Screen & System Audio Recording, turn this app on, then restart it. Or paste a screenshot with ⌘V (⌃⇧⌘4 copies one).',
    };
  }
  log('window', 'taking a screenshot (window hidden meanwhile)');
  const display = screen.getDisplayMatching(win.getBounds());
  const wasVisible = win.isVisible();
  win.hide(); // the assistant must not appear in its own screenshot
  await new Promise((r) => setTimeout(r, 300)); // let the screen repaint without the window
  try {
    const f = display.scaleFactor;
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: Math.round(display.size.width * f), height: Math.round(display.size.height * f) },
    });
    const src = sources.find((s) => s.display_id === String(display.id)) ?? sources[0];
    if (!src) return null;
    const chosen = await chooseArea(display, src.thumbnail);
    if (chosen === 'cancelled') return { cancelled: true };
    const img = chosen.getSize().width > 1600 ? chosen.resize({ width: 1600, quality: 'good' }) : chosen;
    return `data:image/jpeg;base64,${img.toJPEG(80).toString('base64')}`;
  } catch {
    return null;
  } finally {
    if (wasVisible) showWindow();
  }
}

function wireIpc() {
  // Only the chat window may ask for any of this.
  const ours = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => e.sender === win?.webContents;
  const handle = (channel: string, run: (...args: any[]) => unknown) =>
    ipcMain.handle(channel, (e, ...args) => {
      if (!ours(e)) throw new Error('Not allowed.');
      return run(...args);
    });
  handle('assistant:capture', () => captureScreen());
  const allowed = new Set(['submit', 'answer', 'stop', 'confirm', 'cancel', 'fallback', 'new', 'wait']);
  handle('assistant:message', async (msg: UiToCore) => {
    if (!msg || typeof msg !== 'object' || !allowed.has(msg.type)) return [{ type: 'error', message: 'Unknown message.' }];
    const out = await core!.session.handle(msg);
    // A sign-in usually finishes while the window is hidden behind the browser: say so.
    // The same goes for a ticket that was created after the window was hidden.
    const done = out.find((m) => m.type === 'result' && m.ok);
    if (done && done.type === 'result' && !win?.isVisible() && !SMOKE) {
      const title = done.stamp === 'Connected' ? 'Connected' : done.stamp ?? done.text.replace(/^Created (.*)$/, '$1 created');
      showPopup('toast', { title, body: done.stamp ? done.text : 'Open Kyro to see it.' });
    }
    return out;
  });
  handle('assistant:connections', () => core!.describe());
  handle('assistant:audit', () => core!.audit.list());
  ipcMain.on('assistant:hide', (e) => {
    if (!ours(e)) return;
    log('window', 'hidden (Esc)');
    hideWindow();
  });
  // The page reports how tall it is; the window grows or shrinks to match, anchored at the top.
  ipcMain.on('assistant:resize', (e, height: unknown) => {
    if (!ours(e) || !win || DEMO || typeof height !== 'number' || !Number.isFinite(height)) return;
    const max = Math.min(MAX_HEIGHT, availableHeight);
    win.setContentSize(WIDTH, Math.round(Math.max(MIN_HEIGHT, Math.min(height, max))));
  });
  handle('assistant:autocreate', (on: unknown) => setAutoCreate(on === true));
  // The theme button: every window (and the Mac's blur) follows nativeTheme, and the choice is kept for next time.
  handle('assistant:theme', (theme: unknown) => {
    if (theme !== 'light' && theme !== 'dark') return;
    nativeTheme.themeSource = settings.theme = theme;
    log('theme', theme);
    saveSettings();
  });
  ipcMain.on('popup:action', (e, action: unknown) => {
    if (popup && e.sender === popup.webContents) onPopup(String(action));
  });
}

async function smokeTest() {
  const out: Record<string, unknown> = { hotkey: hotkeyLabel, dataDir };
  await new Promise<void>((resolve) => win!.webContents.once('did-finish-load', () => resolve()));
  const run = (js: string) => win!.webContents.executeJavaScript(js);
  out.apiExposed = await run('typeof window.api');
  const described = (await run('window.api.connections()')) as { connections: { name: string; status: unknown }[]; llm: boolean; autoCreate: boolean; examples: string[] };
  out.connections = described.connections.map((c) => `${c.name}: ${JSON.stringify(c.status)}`);
  out.llm = described.llm;
  out.autoCreate = described.autoCreate;
  out.examples = described.examples;
  out.pageTitle = await run('document.title');

  // Drive the real UI. Writes are impossible here: auto-create is forced off and nothing is confirmed.
  // States that need a real write (a created ticket) are drawn from fixed messages, never sent to a tool.
  settings.autoCreate = false;
  placeWindow(); // where it opens for real, so the screen-fit logic is exercised too
  win!.showInactive(); // a hidden window cannot be captured
  const theme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // Acrylic is composed by Windows, so it is missing from a page capture. Crop the real screen to the
  // window (plus a margin for its shadow) instead; only that crop is saved, never the whole screen.
  const shot = async (name: string) => {
    await wait(450); // let the window finish resizing and animating
    if (process.env.SMOKE_NOSHOT === '1') return; // never crop the screen when something else may be on top
    let png: Buffer;
    try {
      if (MAC) throw new Error('no acrylic on a Mac: the page capture is exact and needs no screen permission');
      const b = win!.getBounds();
      const d = screen.getDisplayMatching(b);
      const f = d.scaleFactor;
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(d.size.width * f), height: Math.round(d.size.height * f) } });
      const src = sources.find((s) => s.display_id === String(d.id)) ?? sources[0];
      const full = src.thumbnail.getSize();
      const m = PAD; // exactly the window: nothing of the desktop around it is kept
      const x = Math.max(0, Math.round((b.x - d.bounds.x + m) * f));
      const y = Math.max(0, Math.round((b.y - d.bounds.y + m) * f));
      const w = Math.min(full.width - x, Math.round((b.width - 2 * m) * f));
      const h = Math.min(full.height - y, Math.round((b.height - 2 * m) * f));
      png = src.thumbnail.crop({ x, y, width: w, height: h }).toPNG();
    } catch {
      png = (await win!.webContents.capturePage()).toPNG();
    }
    fs.writeFileSync(path.join(dataDir, `smoke-${theme}-${name}.png`), png);
  };
  const submit = async (text: string) => {
    await run(`(() => { const i = document.getElementById('input'); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
    await wait(300);
    for (let i = 0; i < 80 && !(await run(`!document.getElementById('out').hidden && !shell.classList.contains('busy')`)); i++) await wait(500);
  };
  const sizes = async () => ({ window: win!.getContentSize(), shell: await run(`Math.round(document.getElementById('shell').getBoundingClientRect().height)`) });

  out.theme = theme;
  await wait(600);
  out.idle = await sizes();
  await shot('1-idle');

  await run('showTip()');
  await wait(900);
  out.tip = await sizes();
  await shot('2-tip');

  await run('reset()');
  await submit('create a bug in WEB for login crash');
  out.question = { ...(await sizes()), shown: await run(`document.getElementById('out').innerText`) };
  await shot('3-question');

  await run('reset()');
  await submit('create a story in WEB for docs page');
  out.card = { ...(await sizes()), shown: await run(`document.getElementById('out').innerText`) };
  await shot('4-card');

  await run(`reset(); render({ type: 'card', canConfirm: true, unresolved: [], options: [], errors: [], card: { title: 'Create issue', connectionName: 'Atlassian Rovo (live)', rows: [{ field: 'project', title: 'Project', value: 'My Software Team', assumed: false }, { field: 'issuetype', title: 'Issue type', value: 'Task', assumed: false }, { field: 'summary', title: 'Summary', value: 'Update the onboarding checklist', assumed: false }, { field: 'priority', title: 'Priority', value: 'Medium', assumed: true }], warnings: ['This creates a real issue on https://example.atlassian.net.'] } })`);
  await shot('5-live-card');

  await run(`reset(); render({ type: 'result', ok: true, text: 'Created KAN-12', url: 'https://example.invalid/browse/KAN-12' })`);
  await shot('6-done');

  await run(`reset(); shell.classList.add('busy'); document.getElementById('input').value = 'login page crashes on safari';`);
  await shot('7-working');

  await run(`reset(); shell.classList.remove('busy'); document.getElementById('input').value = ''; render({ type: 'assistant', text: 'I drafted a bug ticket for the Safari login crashes, set to High priority because customers are affected. The draft is below.', reasoning: 'Customers are blocked from logging in, which makes it a high-priority bug.', suggestions: ['Add Safari version details', 'Assign to the frontend team'] })`);
  await shot('8-assistant');

  // The screenshot flow: the permission question, then the chip. Drawn from fixed messages; nothing is captured.
  await run(`reset(); render({ type: 'assistant', text: 'Can I take a screenshot of your screen to see the error?', action: 'screenshot' })`);
  await shot('9-ask-screenshot');
  await run(`reset(); (() => { const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="88" height="52"><rect width="88" height="52" fill="#f3f4f6"/><rect width="88" height="7" fill="#1f2937"/><rect x="10" y="16" width="52" height="7" fill="#b91c1c"/><rect x="10" y="28" width="66" height="5" fill="#d1d5db"/><rect x="10" y="38" width="40" height="8" fill="#fecaca"/></svg>'; setImages(['data:image/svg+xml,' + encodeURIComponent(svg)]); document.getElementById('input').value = 'there is an error on this page'; hint(); add(el('div', { class: 'meta', text: 'Screenshot added. It goes to Gemini only when you press Enter. Add a note first if you like, or remove it with the x.' })); })()`);
  await shot('10-attached');

  // History: through the typed command, so the real key handling is exercised.
  await run(`reset(); setImages([]); (() => { const i = document.getElementById('input'); i.value = 'history'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
  await wait(900);
  out.history = { window: win!.getContentSize(), rows: await run(`document.querySelectorAll('#out .opt').length`), open: await run('histOpen') };
  await shot('11-history');

  // A conversation thread, drawn from fixed messages (no model, no writes).
  await run(`reset(); (() => {
    echo('there is an error on this page');
    render({ type: 'assistant', text: 'I drafted a High priority bug: checkout payment fails with a 500 error (ERR-7731). What payment method were you using?' });
    echo('make it highest priority');
    render({ type: 'assistant', text: 'Done, it is now Highest priority.' });
    render({ type: 'card', canConfirm: true, unresolved: [], options: [], errors: [], card: { title: 'Create issue', connectionName: 'Company Jira', rows: [{ field: 'project', title: 'Project', value: 'Website', assumed: false }, { field: 'summary', title: 'Summary', value: '500 error on payment page (ERR-7731)', assumed: false }, { field: 'priority', title: 'Priority', value: 'Highest', assumed: false }], warnings: [] } });
  })()`);
  await shot('12-chat');

  // While the assistant is working.
  await run(`reset(); echo('it is an IT issue, my VPN keeps dropping'); render({ type: 'assistant', text: 'Can I take a screenshot of your screen to see what it shows?', action: 'screenshot' }); echo('yes, but first: it started this morning'); add(el('div', { class: 'typing' }, el('i'), el('i'), el('i')))`);
  await shot('13-typing');
  out.chatPlaceholder = await run('input.placeholder');
  console.log('SMOKE ' + JSON.stringify(out, null, 2));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);
  app.on('window-all-closed', () => {
    /* tray app: keep running */
  });
  app.on('will-quit', () => globalShortcut.unregisterAll());

  app.on('activate', showWindow); // opened again from Finder or Spotlight while running (Mac)

  app.whenReady().then(async () => {
    if (MAC) {
      app.dock?.hide(); // a menu-bar app, like on Windows where it lives in the tray
      // The Edit menu makes ⌘C, ⌘V, ⌘X, ⌘A and ⌘Z work in the text box. No Hide item, so ⌘H opens the history.
      Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: app.name, submenu: [{ role: 'quit' }] }, { role: 'editMenu' }]));
    }
    if (SMOKE) settings.autoCreate = false;
    if (settings.theme === 'light' || settings.theme === 'dark') nativeTheme.themeSource = settings.theme; // the theme button's last choice
    if (process.env.SMOKE_THEME === 'light' || process.env.SMOKE_THEME === 'dark') nativeTheme.themeSource = process.env.SMOKE_THEME;
    // Our pages need no camera, microphone, location or the like; only copying the sign-in code.
    const allowed = (permission: string) => permission === 'clipboard-sanitized-write';
    session.defaultSession.setPermissionRequestHandler((_wc, permission, done) => done(allowed(permission)));
    session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowed(permission));
    // The saved Jira sign-in is encrypted with the operating system's own protection where there is one.
    const cipher = safeStorage.isEncryptionAvailable()
      ? { encrypt: (text: string) => safeStorage.encryptString(text), decrypt: (data: Buffer) => safeStorage.decryptString(data) }
      : undefined;
    try {
      core = await createApp(loadEnv(), { dataDir, root: app.getAppPath(), autoCreate: () => settings.autoCreate, cipher });
    } catch (e) {
      // With ROVO_ONLY there is no fallback connection, so say what is wrong instead of failing silently.
      console.error((e as Error).message);
      dialog.showErrorBox('Kyro could not start', (e as Error).message);
      app.exit(1);
      return;
    }
    wireIpc();
    createWindow();

    const hk = registerHotkey(globalShortcut, HOTKEYS, toggleWindow);
    hotkeyLabel = hk.ok ? labelOf(hk.accelerator, process.platform) : 'no hotkey (all combinations taken)';

    buildTray();
    console.log(`Hotkey: ${hotkeyLabel}  |  LLM: ${core.llmEnabled ? 'on' : 'built-in rules'}  |  Create without asking: ${settings.autoCreate}`);
    if (core.rovoError) console.log(`Rovo skipped: ${core.rovoError}`);
    if (core.m365Error) console.log(`Microsoft 365 skipped: ${core.m365Error}`);

    if (SMOKE) {
      await smokeTest();
      await core.close();
      app.exit(0);
    } else if (DEMO) {
      settings.autoCreate = false; // the demo is about the confirmation card
      await new Promise<void>((r) => win!.webContents.once('did-finish-load', () => r()));
      win!.setContentSize(WIDTH, DEMO_HEIGHT);
      win!.showInactive();
      const demo = await recordDemo(win!, path.join(dataDir, 'frames'), JSON.parse(process.env.DEMO_SCRIPT!));
      console.log(`DEMO ${demo.frames} frames, created: ${demo.created.join(', ') || 'nothing'}`);
      await core.close();
      app.exit(0);
    } else if (!hk.ok) {
      showWindow();
    }
  });
}
