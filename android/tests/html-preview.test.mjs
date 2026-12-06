import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { wrapPreload } from '../patchers/patch.mjs';

const client = new URL('../client/', import.meta.url);
const desktop = new URL('../../mac/clients/desktop/', import.meta.url);

const fixturePreload = `
  const { ipcRenderer: ipc, contextBridge: world } = require('electron');
  const t = () => ({ noArgs: null, args: () => null });
  const declarations = { readAttachmentBytes: t().args() };
  world.exposeInMainWorld('desktop', {
    snapshot: () => ipc.sendSync('sand:boot-snapshot-sync'),
    probe: method => ipc.invoke('dune-rpc:main:probe', method),
    call: (method, args) => ipc.invoke('dune-rpc:main:m:' + method, args),
  });`;

class FakeElement {
  constructor(tag, attrs = {}) {
    this.nodeType = 1;
    this.localName = tag;
    this.tagName = tag.toUpperCase();
    this.attributes = new Map(Object.entries(attrs));
    this.children = [];
    this.parentNode = null;
    this.isConnected = true;
    this.classList = { add() {}, toggle() {} };
    this._srcdoc = '';
    this._observers = null;
  }
  get srcdoc() { return this._srcdoc; }
  set srcdoc(value) { this._srcdoc = String(value); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    this._notify({ type: 'attributes', target: this, attributeName: name });
  }
  removeAttribute(name) {
    this.attributes.delete(name);
    this._notify({ type: 'attributes', target: this, attributeName: name });
  }
  append(child) {
    child.parentNode = this;
    child.isConnected = this.isConnected;
    child._observers = this._observers;
    this.children.push(child);
    this._notify({ type: 'childList', target: this, addedNodes: [child], removedNodes: [] });
  }
  remove() {
    if (!this.parentNode) return;
    const parent = this.parentNode;
    parent.children = parent.children.filter(node => node !== this);
    this.parentNode = null;
    this.isConnected = false;
    parent._notify({ type: 'childList', target: parent, addedNodes: [], removedNodes: [this] });
  }
  querySelectorAll(selector) {
    const target = selector.toLowerCase();
    const matches = [];
    const walk = node => {
      for (const child of node.children) {
        if (child.localName === target) matches.push(child);
        walk(child);
      }
    };
    walk(this);
    return matches;
  }
  _notify(record) {
    for (const observer of this._observers ?? []) observer._emit(record);
  }
}

class FakeMutationObserver {
  constructor(callback, registry) {
    this.callback = callback;
    this.registry = registry;
    this.options = null;
  }
  observe(_target, options) {
    this.options = options ?? {};
    this.registry.add(this);
  }
  disconnect() {
    this.registry.delete(this);
  }
  _emit(record) {
    if (record.type === 'childList' && !this.options?.childList) return;
    if (record.type === 'attributes') {
      if (!this.options?.attributes) return;
      if (this.options.attributeFilter && !this.options.attributeFilter.includes(record.attributeName)) return;
    }
    this.callback([record]);
  }
}

function provideGlobals(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
    t.after(() => { if (old) Object.defineProperty(globalThis, key, old); else delete globalThis[key]; });
  }
}

async function stageBridge(t) {
  const dir = await mkdtemp(join(tmpdir(), 'prokbot-html-preview-bridge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'desktop'));
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  for (const name of await readdir(client)) {
    if (name.endsWith('.js') || name.endsWith('.mjs')) await copyFile(new URL(name, client), join(dir, name));
  }
  for (const name of ['i18n.mjs', 'connectors.mjs', 'external-url.mjs', 'dictation.mjs']) {
    await copyFile(new URL(name, desktop), join(dir, 'desktop', name));
  }
  await writeFile(join(dir, 'official-preload.js'), wrapPreload(fixturePreload));
  return pathToFileURL(join(dir, 'bridge.js')).href;
}

test('bridge replaces sand-html-preview iframes with sandboxed static srcdoc from Host attachments', async t => {
  const entry = await stageBridge(t);
  const observers = new Set();
  const root = new FakeElement('html');
  root._observers = observers;
  const iframe = new FakeElement('iframe', {
    sandbox: 'allow-scripts',
    src: `sand-html-preview://attachment/${encodeURIComponent('/exports/demo.html')}`,
  });
  root.append(iframe);

  const events = new EventTarget();
  const html = '<!doctype html><html><body><h1>Preview</h1><script>alert(1)</script></body></html>';
  const htmlBytes = Buffer.from(html, 'utf8');
  const reads = [];

  provideGlobals(t, {
    window: {},
    __grokbotAndroidBoot: { settings: { theme: 'dark' }, systemLocale: 'en' },
    grokbotActivityTime: undefined,
    CSS: { supports: () => true },
    document: { documentElement: root, visibilityState: 'visible', querySelector: () => null, querySelectorAll: s => root.querySelectorAll(s) },
    addEventListener: events.addEventListener.bind(events),
    MutationObserver: class extends FakeMutationObserver { constructor(cb) { super(cb, observers); } },
    Node: { ELEMENT_NODE: 1 },
    HTMLElement: FakeElement,
    getComputedStyle: () => ({ backgroundColor: '' }),
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: () => 0,
  });
  t.after(() => events.dispatchEvent(new Event('pagehide')));

  t.mock.method(globalThis, 'fetch', async (url, init = {}) => {
    if (url === '/events') {
      return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
    }
    if (url === '/local/profile') return Response.json({ displayName: 'Fixture' });
    if (url === '/local/voice/status') return Response.json({ enabled: false });
    if (url === '/local/device') return new Response(null, { status: 204 });
    if (url === '/api/readAttachmentChunk') {
      const { path, offset, length } = JSON.parse(init.body);
      reads.push({ path, offset, length });
      return Response.json({
        totalSize: htmlBytes.length,
        bytesBase64: length ? htmlBytes.subarray(offset, offset + length).toString('base64') : '',
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  await import(entry);
  for (let i = 0; i < 20 && !iframe.srcdoc; i++) await new Promise(r => setTimeout(r, 10));

  assert.equal(iframe.getAttribute('sandbox'), '');
  assert.equal(iframe.getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(iframe.getAttribute('src'), null);
  assert.ok(reads.length >= 2 && reads.every(r => r.path === '/exports/demo.html'));
  assert.match(iframe.srcdoc, /<h1>Preview<\/h1>/);
  assert.doesNotMatch(iframe.srcdoc, /<script/i);
  assert.match(iframe.srcdoc, /script-src 'none'/);
});
