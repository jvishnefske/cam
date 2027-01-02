// @vitest-environment jsdom
// The DAG editor (dag/), from its TypeScript source and from the bundle the
// page loads, against a stand-in for the DagHandle the editor builds DAGs with.
import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const wasm = vi.hoisted(() => {
  /** Records the DAG the editor builds and evaluates it like the MCU would. */
  class DagHandle {
    constructor() {
      this.ops = [];
      wasm.handles.push(this);
    }
    push(op) {
      this.ops.push(op);
      return this.ops.length - 1;
    }
    constant(v) { return this.push({ op: 'const', v }); }
    input(name) { return this.push({ op: 'input', name }); }
    subscribe(name) { return this.push({ op: 'subscribe', name }); }
    output(name, src) { return this.push({ op: 'output', name, a: src }); }
    publish(name, src) { return this.push({ op: 'publish', name, a: src }); }
    add(a, b) { return this.push({ op: 'add', a, b }); }
    mul(a, b) { return this.push({ op: 'mul', a, b }); }
    sub(a, b) { return this.push({ op: 'sub', a, b }); }
    div(a, b) { return this.push({ op: 'div', a, b }); }
    pow(a, b) { return this.push({ op: 'pow', a, b }); }
    neg(a) { return this.push({ op: 'neg', a }); }
    relu(a) { return this.push({ op: 'relu', a }); }
    evaluate() {
      const vals = [];
      const f = {
        const: (o) => o.v, input: () => wasm.inputValue, subscribe: () => wasm.inputValue,
        output: (o) => vals[o.a], publish: (o) => vals[o.a],
        add: (o) => vals[o.a] + vals[o.b], mul: (o) => vals[o.a] * vals[o.b],
        sub: (o) => vals[o.a] - vals[o.b], div: (o) => vals[o.a] / vals[o.b],
        pow: (o) => vals[o.a] ** vals[o.b], neg: (o) => -vals[o.a], relu: (o) => Math.max(0, vals[o.a]),
      };
      for (const o of this.ops) vals.push(f[o.op](o));
      return vals;
    }
    to_cbor() { return new TextEncoder().encode(JSON.stringify(this.ops)); }
    free() { this.freed = true; }
  }
  return { DagHandle, handles: [], failInit: false, inputValue: 0 };
});

vi.mock('../pkg/rustcam.js', () => ({
  default: async () => {
    if (wasm.failInit) throw new Error('no wasm here');
  },
  DagHandle: wasm.DagHandle,
}));

const page = fs.readFileSync('dag/index.html', 'utf8');
// Parse the page with the DOM instead of regular expressions, then drop its scripts: the tests import
// the editor module themselves.
const parsedPage = new DOMParser().parseFromString(page, 'text/html');
parsedPage.querySelectorAll('script').forEach((script) => script.remove());
const body = parsedPage.body.innerHTML;

const editors = {
  'dag-editor.ts': () => import('../dag/dag-editor.ts'),
  'dag-editor.js': () => import('../dag/dag-editor.js'),
};

const $ = (id) => document.getElementById(id);
const text = (id) => $(id).textContent;
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const nodeGroups = () => [...document.querySelectorAll('#canvas g[data-id]')];
const nodeGroup = (id) => document.querySelector(`#canvas g[data-id="${id}"]`);
const mouse = (el, type, init = {}) => el.dispatchEvent(new MouseEvent(type, { bubbles: true, ...init }));
const key = (k, init = {}) => document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, ...init }));
const add = (op) => $('toolbar').querySelector(`button[data-op="${op}"]`).click();
const select = (id) => {
  mouse(nodeGroup(id).querySelector('rect'), 'mousedown');
  mouse($('canvas'), 'mouseup');
};
const connect = (from, to, port = 0) => {
  mouse(nodeGroup(from).querySelector('[data-side="out"]'), 'mousedown');
  mouse(nodeGroup(to).querySelector(`[data-side="in"][data-port="${port}"]`), 'mousedown');
};
const inspectorInput = (i = 0) => $('insp-body').querySelectorAll('input')[i];
const change = (el, value) => {
  el.value = value;
  el.dispatchEvent(new Event('change'));
};

let fetchMock;

const reply = (status, json) => Promise.resolve({ ok: status < 400, status, json: async () => json });

beforeEach(() => {
  wasm.handles.length = 0;
  wasm.failInit = false;
  wasm.inputValue = 0;
  document.body.innerHTML = body;
  localStorage.clear();
  fetchMock = vi.fn((url) => reply(url === '/api/channels' ? 200 : 404, { inputs: ['adc0', 'adc1'], outputs: ['pwm0'] }));
  vi.stubGlobal('fetch', fetchMock);
  vi.resetModules();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(Object.keys(editors))('%s', (file) => {
  const start = async () => {
    await editors[file]();
    await flush();
  };

  it('starts empty with the wasm loaded and the channel list fetched', async () => {
    await start();
    expect(text('st-result')).toBe('WASM loaded');
    expect(text('st-nodes')).toBe('Nodes: 0');
    expect(fetchMock).toHaveBeenCalledWith('/api/channels');
  });

  it('falls back to standalone mode without the wasm', async () => {
    wasm.failInit = true;
    await start();
    expect(text('st-result')).toBe('WASM not available (standalone mode)');
    $('btn-eval').click();
    await flush();
    expect(text('st-result')).toBe('WASM not loaded');
    $('btn-push').click();
    await flush();
    expect(text('st-result')).toBe('WASM not loaded');
  });

  it('reports that it cannot start on a page without its markup', async () => {
    document.body.innerHTML = '<p>No editor here</p>';
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await start();
    expect(error).toHaveBeenCalledWith('DAG editor failed to start', expect.any(TypeError));
    expect(document.body.textContent).toBe('No editor here');
  });

  it('adds one node of each kind from the toolbar', async () => {
    await start();
    for (const op of ['const', 'input', 'output', 'add', 'mul', 'sub', 'div', 'pow', 'neg', 'relu', 'sub_ps', 'pub_ps']) add(op);
    expect(text('st-nodes')).toBe('Nodes: 12');
    const labels = nodeGroups().map((g) => g.querySelector('text').textContent);
    expect(labels).toEqual(['C', 'IN', 'OUT', '+', '\u00d7', '\u2212', '\u00f7', '^', '\u2212x', 'ReLU', 'SUB', 'PUB']);
    // Binary ops have two input ports; sinks have no output port.
    expect(nodeGroup(3).querySelectorAll('[data-side="in"]')).toHaveLength(2);
    expect(nodeGroup(2).querySelector('[data-side="out"]')).toBeNull();
    expect(nodeGroup(11).querySelector('[data-side="out"]')).toBeNull();
  });

  it('wires and evaluates (2 + 3) * x into an output', async () => {
    await start();
    add('const'); add('const'); add('add'); add('input'); add('mul'); add('output');
    select(0); change(inspectorInput(), '2');
    select(1); change(inspectorInput(), '3');
    connect(0, 2, 0); connect(1, 2, 1);
    connect(2, 4, 0); connect(3, 4, 1);
    connect(4, 5, 0);
    expect(document.querySelectorAll('#canvas line')).toHaveLength(5);

    wasm.inputValue = 4;
    $('btn-eval').click();
    await flush();

    expect(text('st-result')).toBe('Result: 20.0000');
    const [h] = wasm.handles;
    expect(h.freed).toBe(true);
    // The output reads the product through its src port.
    expect(h.ops.at(-1)).toMatchObject({ op: 'output', name: 'out_5', a: h.ops.findIndex((o) => o.op === 'mul') });
    expect(text('st-cbor')).toBe(`CBOR: ${h.to_cbor().length}B`);
    select(4);
    expect($('insp-body').textContent).toContain('Result: 20.000000');
    expect($('insp-body').textContent).toContain('a \u2190 #2, b \u2190 #3');
  });

  it('reports an evaluation error', async () => {
    await start();
    add('const');
    vi.spyOn(wasm.DagHandle.prototype, 'evaluate').mockImplementation(() => {
      throw new Error('cycle');
    });
    $('btn-eval').click();
    await flush();
    expect(text('st-result')).toBe('Error: Error: cycle');
  });

  it('pushes the DAG to the MCU as CBOR and reports the outcome', async () => {
    await start();
    add('const'); add('pub_ps');
    connect(0, 1);
    fetchMock.mockImplementation(() => reply(200, {}));
    $('btn-push').click();
    await flush();
    const size = wasm.handles[0].to_cbor().length;
    expect(text('st-result')).toBe(`Pushed ${size}B to MCU`);
    expect(fetchMock).toHaveBeenCalledWith('/api/dag', expect.objectContaining({ method: 'POST', headers: { 'Content-Type': 'application/cbor' } }));

    fetchMock.mockImplementation(() => reply(503, {}));
    $('btn-push').click();
    await flush();
    expect(text('st-result')).toBe('Push failed: 503');

    fetchMock.mockImplementation(() => Promise.reject(new Error('offline')));
    $('btn-push').click();
    await flush();
    expect(text('st-result')).toBe('Push error: Error: offline');
  });

  it('edits names and channels in the inspector', async () => {
    await start();
    add('input'); add('output'); add('sub_ps');
    select(0);
    const channel = $('insp-body').querySelector('select');
    expect([...channel.options].map((o) => o.value)).toEqual(['', 'adc0', 'adc1']);
    change(channel, 'adc1');
    expect(nodeGroup(0).querySelectorAll('text')[1].textContent).toBe('adc1');
    select(0);
    change(inspectorInput(), 'custom');
    expect(nodeGroup(0).querySelectorAll('text')[1].textContent).toBe('custom');
    select(1);
    expect(text('insp-title')).toBe('OUT #1');
    change(inspectorInput(), 'motor');
    expect(nodeGroup(1).querySelectorAll('text')[1].textContent).toBe('motor');
    select(2);
    expect($('insp-body').querySelector('select')).not.toBeNull();
    mouse($('canvas'), 'mousedown');
    expect($('node-inspector').style.display).toBe('none');
  });

  it('drags nodes, deletes the selection and undoes and redoes edits', async () => {
    await start();
    add('const'); add('neg');
    connect(0, 1);
    mouse(nodeGroup(0).querySelector('rect'), 'mousedown', { clientX: 0, clientY: 0 });
    mouse($('canvas'), 'mousemove', { clientX: 1000, clientY: 1000 });
    mouse($('canvas'), 'mouseup');
    expect(nodeGroup(0).getAttribute('transform')).toMatch(/^translate\(\d+(\.\d+)?,\d+(\.\d+)?\)$/);

    select(0);
    inspectorInput().focus();
    key('Delete');
    expect(text('st-nodes')).toBe('Nodes: 2');
    inspectorInput().blur();
    key('Delete');
    expect(text('st-nodes')).toBe('Nodes: 1');
    expect(document.querySelectorAll('#canvas line')).toHaveLength(0);

    key('z', { ctrlKey: true });
    expect(text('st-nodes')).toBe('Nodes: 2');
    expect(document.querySelectorAll('#canvas line')).toHaveLength(1);
    key('z', { metaKey: true, shiftKey: true });
    expect(text('st-nodes')).toBe('Nodes: 1');
    key('Z', { ctrlKey: true });
    key('Backspace');
    expect(text('st-nodes')).toBe('Nodes: 2');
  });

  it('saves the DAG a second after an edit and restores it on the next visit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await editors[file]();
    await vi.advanceTimersByTimeAsync(0);
    add('const'); add('relu');
    await vi.advanceTimersByTimeAsync(1000);
    const saved = JSON.parse(localStorage.getItem('dag:state'));
    expect(saved.nodes.map((n) => n.op)).toEqual(['const', 'relu']);
    expect(saved.nextId).toBe(2);

    document.body.innerHTML = body;
    vi.resetModules();
    await editors[file]();
    await vi.advanceTimersByTimeAsync(0);
    expect(text('st-nodes')).toBe('Nodes: 2');

    $('btn-clear').click();
    expect(text('st-nodes')).toBe('Nodes: 0');
    expect(localStorage.getItem('dag:state')).toBeNull();
  });

  it('ignores a corrupt saved DAG', async () => {
    localStorage.setItem('dag:state', '{not json');
    await start();
    expect(text('st-nodes')).toBe('Nodes: 0');
  });

  it('shows live values in debug mode and on the hardware panel', async () => {
    await start();
    add('input'); add('output');
    select(0);
    change($('insp-body').querySelector('select'), 'adc0');
    connect(0, 1);
    fetchMock.mockImplementation(() => reply(200, {}));
    $('btn-push').click();
    await flush();

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    fetchMock.mockImplementation((url) =>
      url === '/api/pubsub' ? reply(200, { '_dbg/0': 1.5, '_dbg/1': 3, '_dbg/9': 7, temp: 21.25, other: 1 }) : reply(200, {}),
    );
    $('btn-debug').click();
    await flush();
    expect($('btn-debug').classList.contains('active')).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith('/api/debug', { method: 'POST' });
    await vi.advanceTimersByTimeAsync(250);
    await flush();
    expect(text('hw-body')).toBe(' IN:adc0=1.50  OUT:out_1=3.00  PS:temp=21.25  PS:other=1.00');
    expect(nodeGroup(1).querySelectorAll('text')[1].textContent).toBe('out_1');

    fetchMock.mockImplementation(() => reply(500, {}));
    await vi.advanceTimersByTimeAsync(250);
    fetchMock.mockImplementation(() => Promise.reject(new Error('offline')));
    await vi.advanceTimersByTimeAsync(250);
    $('btn-debug').click();
    await flush();
    expect($('btn-debug').classList.contains('active')).toBe(false);
  });

  it('toggles the hardware panel and the 2 Hz auto-tick', async () => {
    await start();
    // jsdom's CSS parser drops the panel's whole inline style (browsers keep
    // display:none), so state the starting point the page has in a browser.
    $('hw-panel').style.display = 'none';
    $('btn-hw').click();
    expect($('hw-panel').style.display).toBe('block');
    expect(text('hw-body')).toBe(' (none)');
    $('btn-hw').click();
    expect($('hw-panel').style.display).toBe('none');

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    fetchMock.mockImplementation(() => Promise.reject(new Error('offline')));
    $('btn-autotick').click();
    expect($('btn-autotick').classList.contains('active')).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/tick')).toHaveLength(2);
    $('btn-autotick').click();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/tick')).toHaveLength(2);
    expect($('btn-autotick').classList.contains('active')).toBe(false);
  });

  it('keeps the known channels when a refresh is refused or lists none', async () => {
    await start();
    add('input');
    const channels = () => {
      select(0);
      return [...$('insp-body').querySelector('select').options].map((o) => o.value);
    };
    expect(channels()).toEqual(['', 'adc0', 'adc1']);
    $('hw-panel').style.display = 'none';
    fetchMock.mockImplementation(() => reply(503, {}));
    $('btn-hw').click();
    await flush();
    expect(channels()).toEqual(['', 'adc0', 'adc1']);
    $('btn-hw').click();
    fetchMock.mockImplementation(() => reply(200, {}));
    $('btn-hw').click();
    await flush();
    expect(channels()).toEqual(['', 'adc0', 'adc1']);
  });

  it('shows unevaluated inputs and outputs on the hardware panel', async () => {
    await start();
    add('input'); add('output');
    select(0);
    change($('insp-body').querySelector('select'), 'adc1');
    connect(0, 1);
    $('hw-panel').style.display = 'none';
    $('btn-hw').click();
    expect(text('hw-body')).toBe(' IN:adc1=?  OUT:out_1=?');
  });

  it('unlinks a deleted node from the second input it fed', async () => {
    await start();
    add('const'); add('const'); add('sub');
    connect(0, 2, 0); connect(1, 2, 1);
    expect(document.querySelectorAll('#canvas line')).toHaveLength(2);
    select(1);
    key('Delete');
    expect(text('st-nodes')).toBe('Nodes: 2');
    expect(document.querySelectorAll('#canvas line')).toHaveLength(1);
    // Nothing is selected any more, so a second Delete removes nothing.
    key('Delete');
    expect(text('st-nodes')).toBe('Nodes: 2');
  });

  it('keeps the last 50 edits for undo', async () => {
    await start();
    for (let i = 0; i < 55; i++) add('const');
    expect(text('st-nodes')).toBe('Nodes: 55');
    for (let i = 0; i < 60; i++) key('z', { ctrlKey: true });
    expect(text('st-nodes')).toBe('Nodes: 5');
  });

  it('keeps going when the channel list or debug switch cannot be reached', async () => {
    fetchMock.mockImplementation(() => Promise.reject(new Error('offline')));
    await start();
    expect(text('st-result')).toBe('WASM loaded');
    $('btn-debug').click();
    await flush();
    expect($('btn-debug').classList.contains('active')).toBe(true);
    $('btn-debug').click();
    await flush();
  });
});

describe('dag-editor.ts DAG building', () => {
  it('maps every node kind onto the DagHandle, sources before users', async () => {
    await import('../dag/dag-editor.ts');
    await flush();
    // Added out of order: users before their sources.
    for (const op of ['sub', 'div', 'pow', 'neg', 'relu', 'pub_ps', 'const', 'sub_ps']) add(op);
    connect(6, 0, 0); connect(7, 0, 1);
    connect(6, 1, 0); connect(7, 1, 1);
    connect(6, 2, 0); connect(7, 2, 1);
    connect(0, 3, 0);
    connect(3, 4, 0);
    connect(4, 5, 0);
    select(6); change(inspectorInput(), '3');
    wasm.inputValue = 2;
    $('btn-eval').click();
    await flush();
    const [h] = wasm.handles;
    expect(h.ops.map((o) => o.op)).toEqual(['const', 'subscribe', 'sub', 'div', 'pow', 'neg', 'relu', 'publish']);
    expect(h.ops.at(-1)).toMatchObject({ op: 'publish', name: 'pub_5' });
    // relu(-(3 - 2)) = 0 reaches the publish node.
    expect(text('st-result')).toBe('Result: 2.0000');
    select(5);
    expect($('insp-body').textContent).toContain('Result: 0.000000');
  });
});
