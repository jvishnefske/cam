// @vitest-environment jsdom
// The Trunk-built RustCAM app (index.html) running its real wasm in jsdom.
import fs from 'node:fs';
import { crc32 } from 'node:zlib';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  RecordingContext2D, boxStl, button, decodeCborMap, importSiteFile, letGlobalPassAsWindow, tick, trunkAssets,
} from './helpers.js';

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
  // A real socket copies the bytes when it queues them; the glue passes a view of wasm memory.
  send(data) { this.sent.push(data instanceof Uint8Array ? Uint8Array.from(data) : data); }
  close() { this.readyState = 3; }
  emit(type, init = {}) {
    if (type === 'open') this.readyState = 1;
    const event = type === 'message' ? new MessageEvent('message', init) : new Event(type);
    this.dispatchEvent(event);
    this[`on${type}`]?.(event);
  }
}

/** Blobs handed to URL.createObjectURL, by the URL it returned. */
const objectUrls = new Map();
const revokedUrls = new Set();
/** The downloads the page started by clicking a link: its href and file name. */
const downloads = [];

beforeAll(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  letGlobalPassAsWindow();
  vi.stubGlobal('WebSocket', FakeWebSocket);
  // Sketch mode calls the constraint solver of the CAM core (pkg/rustcam.js)
  // through a global __rustcam, which the page is meant to provide. The
  // deployed index.html doesn't yet (a webCAM bug), so load the real module.
  const solver = await importSiteFile('pkg/rustcam.js', 'sketch');
  solver.initSync({ module: fs.readFileSync('pkg/rustcam_bg.wasm') });
  vi.stubGlobal('__rustcam', solver);
  // jsdom has no 2D canvas and lays nothing out: give canvases a recording
  // context and a size, as a browser would.
  vi.stubGlobal('CanvasRenderingContext2D', RecordingContext2D);
  HTMLCanvasElement.prototype.getContext = function getContext(type) {
    if (type !== '2d') return null;
    this.recording ??= new RecordingContext2D(this);
    return this.recording;
  };
  HTMLCanvasElement.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 440, 440);
  // The DAG editor's 700x400 viewBox, laid out at its natural size.
  SVGSVGElement.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 700, 400);
  // No Blob URLs, clipboard or navigation in jsdom either.
  URL.createObjectURL = (blob) => {
    const url = `blob:cam/${objectUrls.size + 1}`;
    objectUrls.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = (url) => revokedUrls.add(url);
  HTMLAnchorElement.prototype.click = function click() {
    downloads.push({ href: this.href, download: this.download });
  };
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { text: '', async writeText(text) { this.text = text; } },
  });
  const { js, wasm } = trunkAssets();
  app = await importSiteFile(js);
  app.initSync({ module: fs.readFileSync(wasm) });
  await tick(100);
});

/** The text of a Blob (jsdom's Blob has no text()). */
const blobText = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result);
  reader.onerror = () => reject(reader.error);
  reader.readAsText(blob);
});

/** Sends a mouse event of `type` at client point (x, y) to `target`. */
const mouse = (target, type, x, y) =>
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }));

/** The MCU's CBOR replies to a firmware upload ({0: tag, 1: value}). */
const cbor = {
  fwReady: (maxChunk) => new Uint8Array([0xa2, 0x00, 0x14, 0x01, 0x18, maxChunk]).buffer,
  fwChunkAck: (next) => new Uint8Array([0xa2, 0x00, 0x15, 0x01, 0x18, next]).buffer,
  fwFinishAck: () => new Uint8Array([0xa1, 0x00, 0x16]).buffer,
};

const mode = async (label) => {
  button(document.querySelector('nav.mode-bar'), label).click();
  await tick();
  return document.querySelector('.main-content');
};

/** Opens one sub-tab of the Dataflow mode. */
const dataflowTab = async (tab) => {
  const main = await mode('Dataflow');
  button(main.querySelector('nav.sub-tabs'), tab).click();
  await tick();
  return main;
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

  it('draws sketch shapes on its canvas and lists them', async () => {
    const main = await mode('Sketch');
    const canvas = main.querySelector('canvas');
    const ctx = canvas.getContext('2d');
    await tick();
    // The 440 px canvas shows the 100 mm sheet at 4 px/mm inside a 20 px margin.
    expect(canvas.width).toBe(440);
    expect(ctx.callsTo('setTransform')).toContainEqual([1, 0, 0, 1, 0, 0]);
    expect(ctx.callsTo('fillText')).toContainEqual(['0,0', 22, 16]);
    expect(ctx.callsTo('fillText')).toContainEqual(['100,100', 380, 432]);

    button(main, 'Circle').click();
    await tick();
    mouse(canvas, 'mousedown', 220, 220);
    mouse(canvas, 'mousemove', 260, 220);
    mouse(canvas, 'mouseup', 260, 220);
    await tick();
    expect(main.textContent).toContain('Shapes (1)');
    expect(main.textContent).toContain('1. Circle r=10 at (50,50)');
    expect(ctx.callsTo('arc')).toContainEqual([220, 220, 40, 0, 2 * Math.PI]);

    button(main, 'Polyline').click();
    await tick();
    ctx.calls.length = 0;
    mouse(canvas, 'click', 60, 60);
    mouse(canvas, 'click', 100, 60);
    await tick();
    // Each polyline vertex is marked with a dot while the line is drawn.
    expect(ctx.callsTo('arc')).toContainEqual([60, 60, 3, 0, 2 * Math.PI]);
    expect(ctx.callsTo('arc')).toContainEqual([100, 60, 3, 0, 2 * Math.PI]);
    canvas.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await tick();
    expect(main.textContent).toContain('Shapes (2)');

    button(main, 'Clear All').click();
    await tick();
    expect(main.textContent).toContain('No shapes yet.');
  });

  it('turns a loaded STL into G-code it can copy and download', { timeout: 10000 }, async () => {
    const main = await mode('CAM');
    const input = main.querySelector('.drop-zone input[type=file]');
    const file = new File([boxStl(10, 10, 10)], 'cube.stl', { type: 'model/stl' });
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(main.textContent).toMatch(/cube\.stl/), { timeout: 3000 });
    button(main, 'Generate G-code').click();
    await vi.waitFor(() => expect(main.textContent).toMatch(/Done -- \d+ lines of G-code\./), { timeout: 4000 });
    const lines = Number(/Done -- (\d+) lines/.exec(main.textContent)[1]);

    button(main, 'Copy').click();
    await vi.waitFor(() => expect(button(main, 'Copied!')).toBeTruthy());
    const gcode = navigator.clipboard.text;
    expect(gcode).toContain('G21');
    expect(gcode.trimEnd().split('\n')).toHaveLength(lines);

    button(main, 'Download').click();
    const [download] = downloads;
    expect(download.download).toBe('cube.gcode');
    expect(await blobText(objectUrls.get(download.href))).toBe(gcode);
    expect(revokedUrls.has(download.href)).toBe(true);
  });

  it('wires a block output to another block input by dragging', async () => {
    const main = await mode('Dataflow');
    const blockId = (type) => [...main.querySelectorAll('g.dag-node')]
      .find((g) => g.querySelector('.dag-node-type').textContent === type).dataset.blockId;
    const port = (type, side) => main.querySelector(`.dag-port-${side}-hit[data-block-id="${blockId(type)}"]`);
    const edges = () => main.querySelectorAll('path.dag-edge').length;
    const before = edges();
    const gainIn = port('gain', 'in');
    expect(gainIn.classList.contains('drop-target')).toBe(false);

    mouse(port('constant', 'out'), 'mousedown', 100, 100);
    await tick();
    // While a wire is dragged every input port is highlighted as a drop target.
    expect(gainIn.classList.contains('drop-target')).toBe(true);
    mouse(globalThis, 'mousemove', 150, 120);
    // jsdom does no hit testing: the release lands on the Gain block's input.
    document.elementFromPoint = () => gainIn;
    mouse(globalThis, 'mouseup', 200, 140);
    await tick();
    expect(edges()).toBe(before + 1);
    expect(port('gain', 'in').classList.contains('drop-target')).toBe(false);
    expect(main.querySelector('.dag-edge-error')).toBeNull();
  });

  it('deploys the DAG to the MCU over HTTP and reports the reply', async () => {
    const main = await mode('Dataflow');
    const editor = main.querySelector('.dag-editor-wrapper');
    const status = () => editor.querySelector('.dag-status').textContent;
    let reply;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise((resolve) => { reply = resolve; }));
    button(editor.querySelector('.dag-toolbar'), 'Deploy').click();
    await vi.waitFor(() => expect(status()).toMatch(/^Deploying \d+ nodes \(\d+ bytes\)\.\.\.$/));
    const bytes = Number(/\((\d+) bytes\)/.exec(status())[1]);
    const [request] = fetchSpy.mock.calls[0];
    expect(request.url).toBe('http://169.254.1.61:8080/api/dag');
    expect(request.method).toBe('POST');
    expect(request.headers.get('content-type')).toBe('application/cbor');
    expect(new Uint8Array(await request.arrayBuffer())).toHaveLength(bytes);
    reply(new Response('42 nodes loaded'));
    await vi.waitFor(() => expect(status()).toBe('Deployed: 42 nodes loaded'));

    fetchSpy.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    button(editor.querySelector('.dag-toolbar'), 'Deploy').click();
    await vi.waitFor(() => expect(status()).toMatch(/^Deploy failed: .*Failed to fetch/));
    fetchSpy.mockRestore();
  });

  it('deletes a saved DAG project', async () => {
    const main = await mode('Dataflow');
    expect(localStorage.getItem('dag_project_demo')).not.toBeNull();
    const item = [...main.querySelectorAll('.project-item')].find((li) => li.textContent.startsWith('demo'));
    button(item, 'x').click();
    await tick();
    expect(localStorage.getItem('dag_project_demo')).toBeNull();
    expect(main.querySelector('.dag-project-sidebar').textContent).toContain('No saved projects');
  });

  it('uploads firmware to the MCU in acknowledged chunks over its WebSocket', async () => {
    // The socket closed in an earlier test; the app dials again after its backoff.
    await vi.waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2), { timeout: 3000 });
    const ws = FakeWebSocket.instances[1];
    ws.emit('open');
    await tick();
    expect(document.querySelector('.status-indicator').textContent).toBe('Connected');

    const main = await dataflowTab('Firmware');
    const image = Uint8Array.from({ length: 40 }, (_, i) => (i * 7) & 0xff);
    const input = main.querySelector('input[type=file][accept=".bin"]');
    Object.defineProperty(input, 'files', { value: [new File([image], 'fw.bin')], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
    const crc = crc32(image);
    const hex = `0x${crc.toString(16).toUpperCase().padStart(8, '0')}`;
    await vi.waitFor(() => expect(main.textContent).toContain(`CRC32: ${hex}`));
    expect(main.textContent).toContain('Size: 40 bytes');

    // Firmware frames are tags 20-23; the telemetry page also polls every 2 s (tag 4).
    const firmwareFrames = (from = 0) => ws.sent.slice(from).map(decodeCborMap).filter((m) => m[0] >= 20);
    const lastSent = () => firmwareFrames().at(-1);
    const reply = async (data) => {
      ws.emit('message', { data });
      await tick();
    };
    const start = ws.sent.length;
    button(main, 'Upload').click();
    await tick();
    expect(lastSent()).toEqual({ 0: 20, 1: 40, 2: crc });
    expect(main.textContent).toContain('Preparing...');

    await reply(cbor.fwReady(16));
    expect(lastSent()).toEqual({ 0: 21, 1: 0, 2: image.slice(0, 16) });
    expect(main.textContent).toContain('Uploading (0%)');
    expect(main.querySelector('progress').getAttribute('value')).toBe('16');
    await reply(cbor.fwChunkAck(16));
    expect(lastSent()).toEqual({ 0: 21, 1: 16, 2: image.slice(16, 32) });
    await reply(cbor.fwChunkAck(32));
    expect(lastSent()).toEqual({ 0: 21, 1: 32, 2: image.slice(32) });
    expect(main.textContent).toContain('Uploading (80%)');
    await reply(cbor.fwChunkAck(40));
    expect(lastSent()).toEqual({ 0: 22, 1: crc });
    expect(main.textContent).toContain('Verifying...');
    await reply(cbor.fwFinishAck());
    expect(main.textContent).toContain('Complete!');

    button(main, 'Mark Booted').click();
    await tick();
    expect(lastSent()).toEqual({ 0: 23 });
    // Begin, three chunks, finish, mark booted: one frame per step, nothing resent.
    expect(firmwareFrames(start).map((frame) => frame[0])).toEqual([20, 21, 21, 21, 22, 23]);
  });

  it('shows the telemetry the MCU reports', async () => {
    const main = await dataflowTab('Telemetry');
    const [, ws] = FakeWebSocket.instances;
    // {0: 4, 1: {0: temps [400], 1: bus voltages [9600], 2: fans [1200]}}
    const frame = [0xa2, 0x00, 0x04, 0x01, 0xa3, 0x00, 0x81, 0x19, 0x01, 0x90, 0x01, 0x81, 0x19, 0x25, 0x80, 0x02, 0x81, 0x19, 0x04, 0xb0];
    ws.emit('message', { data: new Uint8Array(frame).buffer });
    await tick();
    const cards = [...main.querySelectorAll('.card')].map((c) => c.textContent);
    // 400 x 62.5 m°C, 9600 x 1.25 mV.
    expect(cards).toEqual(['Temp 025.0C', 'Power 012.000V', 'Fan 01200RPM']);
  });

  it('solves sketch constraints on a drawn line', async () => {
    const main = await mode('Sketch');
    const canvas = main.querySelector('canvas');
    button(main, 'Line').click();
    await tick();
    // From (10,10) to (50,20) mm on the sheet.
    mouse(canvas, 'mousedown', 60, 60);
    mouse(canvas, 'mousemove', 220, 100);
    mouse(canvas, 'mouseup', 220, 100);
    await tick();
    expect(main.textContent).toContain('1. Line (10,10) -> (50,20)');
    const dof = () => /DOF: -?\d+ \([A-Za-z ]+\)/.exec(main.textContent)[0];
    expect(dof()).toBe('DOF: 4 (Under Constrained)');

    button(main, 'Add Constraint').click();
    await tick();
    expect(main.textContent).toContain('Select a shape first.');
    mouse(canvas, 'click', 140, 80);
    await tick();
    const kind = main.querySelector('select');
    kind.value = 'Horizontal';
    kind.dispatchEvent(new Event('change', { bubbles: true }));
    button(main, 'Add Constraint').click();
    await tick();
    expect(main.textContent).toContain('Added Horizontal (id=1).');
    expect(dof()).toBe('DOF: 3 (Under Constrained)');
    expect(main.textContent).toMatch(/1\. Horizontal/);

    const constraintList = [...main.querySelectorAll('div')].find((d) => d.textContent.startsWith('Active Constraints'));
    button(constraintList, 'x').click();
    await tick();
    expect(dof()).toBe('DOF: 4 (Under Constrained)');
    expect(constraintList.textContent).toBe('Active ConstraintsNone');
  });

  it('selects, edits and moves a DAG block', async () => {
    const main = await dataflowTab('DAG Editor');
    const node = () => [...main.querySelectorAll('g.dag-node')]
      .find((g) => g.querySelector('.dag-node-type').textContent === 'constant');
    const rect = node().querySelector('rect');
    expect(node().getAttribute('transform')).toBe('translate(30,30)');
    // A press and release in place selects the block.
    mouse(rect, 'mousedown', 100, 100);
    mouse(globalThis, 'mouseup', 101, 100);
    await tick();
    expect(node().classList.contains('selected')).toBe(true);
    const panel = main.querySelector('.dag-config-panel');
    expect(panel.querySelector('.config-panel-title').textContent).toBe('Constant');

    const value = panel.querySelector('input[type=number]');
    value.value = '2.5';
    value.dispatchEvent(new Event('change', { bubbles: true }));
    await tick();
    expect(panel.querySelector('.config-il').textContent).toContain('2.5');

    mouse(rect, 'mousedown', 100, 100);
    mouse(globalThis, 'mousemove', 150, 130);
    mouse(globalThis, 'mouseup', 150, 130);
    await tick();
    expect(node().getAttribute('transform')).toBe('translate(80,60)');
  });

  it('lists no project that did not fit in local storage', async () => {
    const main = await dataflowTab('DAG Editor');
    const projects = () => main.querySelector('.dag-project-sidebar').textContent;
    const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    });
    const name = main.querySelector('.project-name-input');
    name.value = 'huge';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    button(main, 'Save').click();
    await tick();
    quota.mockRestore();
    expect(localStorage.getItem('dag_project_huge')).toBeNull();
    expect(projects()).not.toContain('huge');

    // With room again the same project saves and is listed.
    button(main, 'Save').click();
    await tick();
    expect(localStorage.getItem('dag_project_huge')).not.toBeNull();
    expect(projects()).toContain('huge');
  });

  // Last on purpose: Play starts a timer that is never cancelled, and it
  // panics on the disposed editor once the DAG editor is remounted (a webCAM
  // bug), so nothing may leave or remount the editor after this test.
  it('runs the DAG simulation until paused', async () => {
    const main = await dataflowTab('DAG Editor');
    const monitor = () => [...main.querySelectorAll('button')].find((b) => b.textContent.includes('Monitor')).textContent;
    const ticks = () => Number(/tick (\d+)/.exec(monitor())[1]);
    const before = ticks();
    button(main, 'Play').click();
    await vi.waitFor(() => expect(ticks()).toBeGreaterThan(before + 1), { timeout: 2000 });
    button(main, 'Pause').click();
    await tick();
    const paused = ticks();
    await tick(250);
    expect(ticks()).toBe(paused);
    expect(main.querySelector('.dag-status').textContent).toBe('Paused');
    // Nothing in this whole run made the app panic.
    const panics = console.error.mock.calls.filter(([message]) => String(message).startsWith('panicked at'));
    expect(panics).toEqual([]);
  });
});
