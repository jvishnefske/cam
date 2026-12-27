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
