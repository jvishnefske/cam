import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The hashed names of the app's glue script and wasm, as index.html loads them. */
export function trunkAssets(html = fs.readFileSync('index.html', 'utf8')) {
  const js = /import init, \* as bindings from '\/cam\/([^']+\.js)'/.exec(html);
  const wasm = /module_or_path: '\/cam\/([^']+\.wasm)'/.exec(html);
  if (!js || !wasm) throw new Error('index.html does not load a Trunk app');
  return { js: js[1], wasm: wasm[1] };
}

/**
 * Imports a file of this site by its path from the repository root. A tag
 * loads a separate copy of the module, with its own module-level state.
 */
export function importSiteFile(path, tag) {
  const url = pathToFileURL(path);
  if (tag) url.search = `copy=${tag}`;
  return import(/* @vite-ignore */ url.href);
}

/**
 * wasm-bindgen's web_sys::window() checks `globalThis instanceof Window`. In
 * jsdom the global object is Node's, so let it pass as the jsdom window it
 * stands in for.
 */
export function letGlobalPassAsWindow() {
  const W = window.Window;
  Object.defineProperty(W, Symbol.hasInstance, {
    configurable: true,
    value: (x) => x === globalThis || W.prototype.isPrototypeOf(x),
  });
}

export const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

/** The button with exactly this text inside `root`. */
export function button(root, text) {
  const found = [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
  if (!found) throw new Error(`no button "${text}"`);
  return found;
}

/**
 * A 2D canvas context that records what is drawn on it: every call as
 * [name, ...args] and every style set as ['set', property, value].
 */
export class RecordingContext2D {
  constructor(canvas) {
    this.canvas = canvas;
    this.calls = [];
    this.styles = {};
  }

  /** The recorded calls to one method. */
  callsTo(name) {
    return this.calls.filter(([n]) => n === name).map(([, ...args]) => args);
  }
}
const drawingMethods = [
  'arc', 'beginPath', 'clearRect', 'closePath', 'fill', 'fillRect', 'fillText', 'lineTo', 'moveTo',
  'restore', 'save', 'setLineDash', 'setTransform', 'stroke', 'strokeRect', 'strokeText',
];
for (const name of drawingMethods) {
  RecordingContext2D.prototype[name] = function record(...args) {
    this.calls.push([name, ...args]);
  };
}
for (const property of ['fillStyle', 'font', 'lineWidth', 'strokeStyle', 'textAlign']) {
  Object.defineProperty(RecordingContext2D.prototype, property, {
    get() { return this.styles[property]; },
    set(value) {
      this.styles[property] = value;
      this.calls.push(['set', property, value]);
    },
  });
}

/** Reads one unsigned integer or byte string argument of a CBOR head at `at`. */
function cborItem(bytes, at) {
  const major = bytes[at] >> 5;
  const info = bytes[at] & 0x1f;
  let value = info;
  let next = at + 1;
  if (info >= 24) {
    const size = 2 ** (info - 24);
    value = 0;
    for (let i = 0; i < size; i++) value = value * 256 + bytes[next + i];
    next += size;
  }
  if (major === 2) return { value: bytes.slice(next, next + value), next: next + value };
  if (major !== 0) throw new Error(`unexpected CBOR major type ${major}`);
  return { value, next };
}

/** Decodes a CBOR map of small unsigned keys to unsigned integers or byte strings. */
export function decodeCborMap(bytes) {
  if (bytes[0] >> 5 !== 5) throw new Error('not a CBOR map');
  const entries = bytes[0] & 0x1f;
  const map = {};
  let at = 1;
  for (let i = 0; i < entries; i++) {
    const key = cborItem(bytes, at);
    const value = cborItem(bytes, key.next);
    map[key.value] = value.value;
    at = value.next;
  }
  return map;
}

/** A binary STL of an axis-aligned box from the origin to (x, y, z). */
export function boxStl(x, y, z) {
  const v = (a, b, c) => [a ? x : 0, b ? y : 0, c ? z : 0];
  const quads = [
    [v(0, 0, 0), v(0, 1, 0), v(1, 1, 0), v(1, 0, 0)],
    [v(0, 0, 1), v(1, 0, 1), v(1, 1, 1), v(0, 1, 1)],
    [v(0, 0, 0), v(1, 0, 0), v(1, 0, 1), v(0, 0, 1)],
    [v(0, 1, 0), v(0, 1, 1), v(1, 1, 1), v(1, 1, 0)],
    [v(0, 0, 0), v(0, 0, 1), v(0, 1, 1), v(0, 1, 0)],
    [v(1, 0, 0), v(1, 1, 0), v(1, 1, 1), v(1, 0, 1)],
  ];
  const tris = quads.flatMap(([a, b, c, d]) => [[a, b, c], [a, c, d]]);
  const buf = new ArrayBuffer(84 + tris.length * 50);
  const view = new DataView(buf);
  view.setUint32(80, tris.length, true);
  tris.forEach((tri, i) => {
    const at = 84 + i * 50 + 12; // normal left as zero
    tri.flat().forEach((coord, j) => view.setFloat32(at + j * 4, coord, true));
  });
  return new Uint8Array(buf);
}
