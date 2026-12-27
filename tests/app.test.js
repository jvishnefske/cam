// @vitest-environment jsdom
// The Trunk-built RustCAM app (index.html) running its real wasm in jsdom.
import fs from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { button, importSiteFile, letGlobalPassAsWindow, tick, trunkAssets } from './helpers.js';

const square = '<svg xmlns="http://www.w3.org/2000/svg" width="20mm" height="20mm" viewBox="0 0 20 20"><rect x="2" y="2" width="16" height="16"/></svg>';

let app;

/** Stands in for the MCU's WebSocket so tests can open, feed and close it. */
class FakeWebSocket extends EventTarget {
  static instances = [];
  constructor(url) {
    super();
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; }
  emit(type, init = {}) {
    if (type === 'open') this.readyState = 1;
    const event = type === 'message' ? new MessageEvent('message', init) : new Event(type);
    this.dispatchEvent(event);
    this[`on${type}`]?.(event);
  }
}

beforeAll(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  letGlobalPassAsWindow();
  vi.stubGlobal('WebSocket', FakeWebSocket);
  const { js, wasm } = trunkAssets();
  app = await importSiteFile(js);
  app.initSync({ module: fs.readFileSync(wasm) });
  await tick(100);
});

const mode = async (label) => {
  button(document.querySelector('nav.mode-bar'), label).click();
  await tick();
  return document.querySelector('.main-content');
};

describe('index.html', () => {
  it('loads the glue and wasm it names, which exist here', () => {
    const { js, wasm } = trunkAssets();
    expect(fs.existsSync(js)).toBe(true);
    expect(fs.existsSync(wasm)).toBe(true);
    expect(() => trunkAssets('<html></html>')).toThrow('does not load a Trunk app');
  });
});

describe('RustCAM app', () => {
  it('starts on the Dataflow mode while it connects to the MCU', () => {
    expect(document.querySelector('.header h1').textContent).toContain('RustCAM');
    expect(document.querySelector('.status-indicator').textContent).toBe('Connecting...');
    expect(document.querySelector('nav.mode-bar .active').textContent).toBe('Dataflow');
  });

  it('follows the state of its WebSocket to the MCU', async () => {
    const [ws] = FakeWebSocket.instances;
    expect(ws.url).toBe('ws://169.254.1.61:8080');
    ws.emit('open');
    await tick();
    expect(document.querySelector('.status-indicator').textContent).toBe('Connected');
    ws.emit('close');
    await tick();
    expect(document.querySelector('.status-indicator').textContent).toBe('Disconnected');
  });

  it('switches between the four modes', async () => {
    expect((await mode('CAM')).querySelector('.drop-zone').textContent).toContain('Drop STL or SVG file');
    expect((await mode('Sketch')).textContent).toContain('Drawing Tools');
    expect((await mode('Panel')).querySelector('.panel-editor')).not.toBeNull();
    expect((await mode('Dataflow')).querySelector('.dag-editor-wrapper')).not.toBeNull();
    expect(document.querySelector('nav.mode-bar .active').textContent).toBe('Dataflow');
  });

  it('opens every Dataflow sub-tab', async () => {
    const main = await mode('Dataflow');
    for (const tab of ['Buses', 'Telemetry', 'I2C Console', 'Firmware', 'Deploy', 'DAG Editor']) {
      button(main.querySelector('nav.sub-tabs'), tab).click();
      await tick();
      expect(main.querySelector('nav.sub-tabs .active').textContent).toBe(tab);
    }
  });

  it('builds, steps and saves a DAG project in the DAG editor', async () => {
    const main = await mode('Dataflow');
    const blocks = [...main.querySelectorAll('.palette-block-btn')];
    expect(blocks.map((b) => b.textContent)).toContain('PID Controller');
    for (const b of blocks) {
      b.click();
      await tick(5);
    }
    const monitor = () => [...main.querySelectorAll('button')].find((b) => b.textContent.includes('Monitor')).textContent;
    expect(monitor()).toContain('tick 0');
    button(main, 'Step').click();
    await tick();
    expect(monitor()).toMatch(/\(\d+ topics, tick 1\)/);
    button(main, 'Reset').click();
    await tick();
    expect(monitor()).toContain('(0 topics, tick 0)');

    const name = main.querySelector('.project-name-input');
    name.value = 'demo';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    button(main, 'Save').click();
    await tick();
    expect(localStorage.getItem('dag_project_demo')).not.toBeNull();
    expect(main.querySelector('.dag-project-sidebar').textContent).toContain('demo');

    button(main.querySelector('nav.sub-tabs'), 'Deploy').click();
    await tick();
    expect(main.textContent).toContain(`${blocks.length} block(s) from editor ready for deployment.`);
    button(main.querySelector('nav.sub-tabs'), 'DAG Editor').click();
    await tick();
  });

  it('adds widgets to an operator panel', async () => {
    const main = await mode('Panel');
    const workspace = main.querySelector('.panel-workspace');
    const before = workspace.children.length;
    for (const w of ['Toggle', 'Slider', 'Gauge', 'Label', 'Button', 'Indicator']) {
      button(main.querySelector('.panel-sidebar'), w).click();
      await tick(10);
    }
    expect(workspace.children.length).toBeGreaterThan(before);
  });

  it('turns a dropped SVG into G-code in CAM mode', { timeout: 10000 }, async () => {
    const main = await mode('CAM');
    const input = main.querySelector('.drop-zone input[type=file]');
    const file = new File([square], 'square.svg', { type: 'image/svg+xml' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(main.textContent).toMatch(/square\.svg/), { timeout: 3000 });
    button(main, 'Generate G-code').click();
    await vi.waitFor(() => expect(main.textContent).toMatch(/Done -- \d+ lines of G-code\./), { timeout: 4000 });
    expect(button(main, 'Copy')).toBeTruthy();
    expect(button(main, 'Download')).toBeTruthy();
  });

  it('exposes the CAM functions on the module the page publishes', () => {
    const profiles = JSON.parse(app.available_profiles());
    expect(profiles.map((p) => p.machine_type)).toContain('cnc_mill');
    const gcode = app.process_svg(square, app.default_config('cnc_mill'));
    expect(gcode).toContain('G21');
    expect(() => app.process_svg(square, 'not json')).toThrow();
  });
});
