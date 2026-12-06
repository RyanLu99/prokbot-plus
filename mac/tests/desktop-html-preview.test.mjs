import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const server = 'https://host.example.test';
const previewUrl = path => `sand-html-preview://attachment/${encodeURIComponent(path)}`;
const main = new URL('../clients/desktop/main.mjs', import.meta.url);

async function startDesktop(t) {
  const appData = await mkdtemp(join(tmpdir(), 'prokbot-html-preview-'));
  t.after(() => rm(appData, { recursive: true, force: true }));
  const profile = join(appData, 'Grok Bot Local');
  await mkdir(profile);
  await writeFile(join(profile, 'connection.json'), JSON.stringify({ server, deviceId: 'test-device', encryptedToken: '' }));

  let startup, workspace;
  const calls = [], external = [], ipc = new Map();
  const newSession = () => {
    const handlers = new Map();
    return { handlers, setSpellCheckerEnabled() {}, protocol: { handle(scheme, handler) {
      assert.equal(handlers.has(scheme), false, 'protocol registered twice on one session');
      handlers.set(scheme, handler);
    } }, webRequest: { onBeforeRequest(listener) { this.filter = listener; } } };
  };
  const defaultSession = newSession();
  const app = Object.assign(new EventEmitter(), {
    setPath() {}, setName() {}, setAppUserModelId() {}, disableHardwareAcceleration() {},
    setAsDefaultProtocolClient() {}, getApplicationNameForProtocol: () => '',
    commandLine: { appendSwitch() {}, getSwitchValue: () => '' },
    getPath: () => appData, getVersion: () => 'test', getLocale: () => 'en',
    requestSingleInstanceLock: () => true, isReady: () => true, focus() {}, quit() {},
    whenReady() {
      calls.push('whenReady');
      return { then(start) { startup = Promise.resolve().then(start); return startup; } };
    },
  });
  let nextId = 0;
  const electron = {
    app,
    BrowserWindow: class extends EventEmitter {
      webContents = Object.assign(new EventEmitter(), { id: ++nextId, mainFrame: {}, session: defaultSession, send() {}, setWindowOpenHandler() {} });
      destroyed = false;
      setBackgroundColor() {}
      setTitleBarOverlay() {}
      isDestroyed() { return this.destroyed; }
      destroy() { this.destroyed = true; this.emit('closed'); }
      async loadFile(file) { if (file.endsWith('index.html')) workspace = this; }
    },
    clipboard: {}, dialog: {}, ipcMain: { on() {}, handle: (channel, handler) => ipc.set(channel, handler) },
    MessageChannelMain: null, Menu: { setApplicationMenu() {}, buildFromTemplate() {} },
    nativeImage: { createFromPath() {} }, nativeTheme: new EventEmitter(), Notification: null,
    protocol: { registerSchemesAsPrivileged: schemes => calls.push(schemes) },
    safeStorage: { isEncryptionAvailable: () => true, decryptString: () => 'fixture'.repeat(3) },
    screen: {}, session: { defaultSession }, shell: { openExternal: url => external.push(url) },
    Tray: class extends EventEmitter { setToolTip() {} setContextMenu() {} },
  };
  globalThis.desktopHtmlPreviewElectronStub = electron;
  process.resourcesPath = profile;
  t.mock.method(globalThis, 'fetch', async () => Response.json({}));
  const sources = {
    electron: `export const { ${Object.keys(electron).join(', ')} } = globalThis.desktopHtmlPreviewElectronStub;`,
    // Supply a preload contract and replace services that need unpacked official assets.
    'node:fs/promises': `import { readFile as read } from 'node:fs/promises';
      export { mkdir } from 'node:fs/promises';
      export const readFile = (file, ...args) => file.endsWith('electron-preload/preload.cjs')
        ? Promise.resolve('({logoutCursor:x().noArgs})') : read(file, ...args);`,
    './local-exec.mjs': 'export const createLocalExec = () => ({ handlers: {}, close() {} });',
    './browser-providers.mjs': 'export const createBrowserProviders = () => ({ handlers: {}, close() {} });',
    './sounds.mjs': 'export const createSounds = () => null;',
    './notifications.mjs': 'export const createNotifications = () => ({ stop() {} }); export const agentFromLink = () => null;',
  };
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === main.href && Object.hasOwn(sources, specifier)) {
        return { shortCircuit: true, url: `data:text/javascript,${encodeURIComponent(sources[specifier])}` };
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    await import(main.href);
    await startup;
    assert.ok(workspace, 'workspace loaded using the saved test connection');
    return { app, calls, defaultSession, external, ipc, newSession, workspace };
  } finally {
    hooks.deregister();
    delete globalThis.desktopHtmlPreviewElectronStub;
    delete process.resourcesPath;
  }
}

function cancelRequest(session, url, webContentsId) {
  return new Promise(resolve => session.webRequest.filter({ url, webContentsId }, ({ cancel }) => resolve(cancel)));
}

test('desktop registers HTML previews before readiness and allows workspace requests only', async t => {
  const { app, calls, defaultSession, newSession, workspace } = await startDesktop(t);
  const scheme = { scheme: 'sand-html-preview', privileges: { standard: true, secure: true } };
  const otherSession = newSession();
  app.emit('session-created', otherSession);

  await t.test('registers only standard and secure privileges before app.whenReady', () => {
    assert.deepEqual(calls, [[scheme], 'whenReady']);
  });
  await t.test('handles the scheme only in the default session', () => {
    assert.equal(typeof defaultSession.handlers.get(scheme.scheme), 'function');
    assert.equal(otherSession.handlers.has(scheme.scheme), false);
  });
  await t.test('allows the preview URL but not unrelated HTTPS traffic', async () => {
    const id = workspace.webContents.id;
    assert.equal(await cancelRequest(defaultSession, 'https://example.com', id), true);
    assert.equal(await cancelRequest(defaultSession, previewUrl('/exports/demo.html'), id), false);
  });
});
