// pkg/rustcam.js: the wasm-bindgen glue of the CAM core that dag/ loads,
// run against its real wasm.
import fs from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { importSiteFile } from './helpers.js';

const square = '<svg xmlns="http://www.w3.org/2000/svg" width="10mm" height="10mm" viewBox="0 0 10 10"><rect x="1" y="1" width="8" height="8"/></svg>';

/** A binary STL of an axis-aligned box from the origin to (x, y, z). */
function boxStl(x, y, z) {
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

let cam;

beforeAll(async () => {
  cam = await importSiteFile('pkg/rustcam.js');
  const wasm = await cam.default({ module_or_path: fs.readFileSync('pkg/rustcam_bg.wasm') });
  expect(wasm.memory).toBeInstanceOf(WebAssembly.Memory);
});

describe('initialisation', () => {
  it('initialises once and hands back the same instance', async () => {
    const again = cam.initSync({ module: new Uint8Array() });
    expect(await cam.default()).toBe(again);
  });
});

describe('machine profiles', () => {
  it('lists the CNC mill and laser cutter profiles with their capabilities', () => {
    const profiles = JSON.parse(cam.available_profiles());
    const mill = profiles.find((p) => p.machine_type === 'cnc_mill');
    expect(mill.capabilities.has_spindle).toBe(true);
    expect(mill.capabilities.available_strategies).toContain('pocket');
    expect(profiles.length).toBeGreaterThan(1);
  });

  it('gives a default job configuration for a machine type', () => {
    const cfg = JSON.parse(cam.default_config('cnc_mill'));
    expect(cfg.machine_type).toBe('cnc_mill');
    expect(cfg.tool_diameter).toBeGreaterThan(0);
    expect(cfg.safe_z).toBeGreaterThan(0);
  });
});

describe('SVG jobs', () => {
  const cfg = () => cam.default_config('cnc_mill');

  it('previews the paths of an SVG in millimetres', () => {
    expect(JSON.parse(cam.preview_svg(square))).toEqual([[[1, 1], [9, 1], [9, 9], [1, 9]]]);
  });

  it('cuts a closed contour inside the rectangle at the cut depth', () => {
    const gcode = cam.process_svg(square, cfg());
    expect(gcode).toMatch(/^\(RustCAM/);
    expect(gcode).toContain('G21');
    const cuts = [...gcode.matchAll(/^G1 X([\d.-]+) Y([\d.-]+) Z([\d.-]+)/gm)].map((m) => m.slice(1).map(Number));
    expect(cuts.length).toBeGreaterThan(3);
    for (const [x, y, z] of cuts) {
      expect(x).toBeGreaterThan(1);
      expect(x).toBeLessThan(9);
      expect(y).toBeGreaterThan(1);
      expect(y).toBeLessThan(9);
      expect(z).toBe(JSON.parse(cfg()).cut_depth);
    }
    expect(cuts.at(-1).slice(0, 2)).toEqual(cuts[0].slice(0, 2));
  });

  it('reports progress while it works', () => {
    const progress = vi.fn();
    expect(cam.process_svg_progress(square, cfg(), progress)).toContain('G21');
    expect(progress).toHaveBeenLastCalledWith(1, 1);
  });

  it('lists the machine moves for simulation', () => {
    const moves = JSON.parse(cam.sim_moves_svg(square, cfg()));
    expect(moves[0]).toMatchObject({ rapid: true });
    expect(moves.some((m) => !m.rapid && m.z < 0)).toBe(true);
  });

  it('throws on SVGs without paths and on bad configuration', () => {
    expect(() => cam.preview_svg('<svg xmlns="http://www.w3.org/2000/svg"/>')).toThrow('No paths found in SVG');
    expect(() => cam.process_svg(square, '{bad')).toThrow();
    expect(() => cam.process_svg_progress(square, '{bad', () => {})).toThrow();
    expect(() => cam.sim_moves_svg(square, '{bad')).toThrow();
  });
});

describe('STL jobs', () => {
  const stl = boxStl(20, 10, 5);
  const cfg = () => JSON.stringify({ ...JSON.parse(cam.default_config('cnc_mill')), strategy: 'slice' });

  it('previews, cuts and simulates a binary STL', () => {
    expect(cam.preview_stl(stl, cfg()).length).toBeGreaterThan(2);
    expect(cam.process_stl(stl, cfg())).toContain('G21');
    const progress = vi.fn();
    expect(cam.process_stl_progress(stl, cfg(), progress)).toContain('G21');
    expect(progress).toHaveBeenCalled();
    expect(JSON.parse(cam.sim_moves_stl(stl, cfg())).length).toBeGreaterThan(0);
  });

  it('throws on data that is not an STL', () => {
    const junk = new Uint8Array([1, 2, 3]);
    expect(() => cam.process_stl(junk, cfg())).toThrow('No triangles found');
    expect(() => cam.preview_stl(junk, cfg())).toThrow();
    expect(() => cam.process_stl_progress(junk, cfg(), () => {})).toThrow();
    expect(() => cam.sim_moves_stl(junk, cfg())).toThrow();
  });
});

describe('sketch solver', () => {
  const snapshot = () => JSON.parse(cam.sketch_snapshot());
  const point = (id) => snapshot().points.find(([pid]) => pid === id)[1];

  it('solves a distance constraint between two points', () => {
    cam.sketch_reset();
    const a = JSON.parse(cam.sketch_add_point(0, 0)).id;
    const b = JSON.parse(cam.sketch_add_point(3, 4)).id;
    cam.sketch_add_constraint('distance', JSON.stringify([a, b]), 10, 0);
    expect(JSON.parse(cam.sketch_solve()).solve.status).toBe('Converged');
    const [p, q] = [point(a), point(b)];
    expect(Math.hypot(q.x - p.x, q.y - p.y)).toBeCloseTo(10, 6);
  });

  it('keeps fixed points where they are', () => {
    cam.sketch_reset();
    const a = JSON.parse(cam.sketch_add_fixed_point(1, 1)).id;
    const b = JSON.parse(cam.sketch_add_point(5, 3)).id;
    cam.sketch_add_constraint('horizontal', JSON.stringify([a, b]), 0, 0);
    cam.sketch_solve();
    expect(point(a)).toMatchObject({ x: 1, y: 1, fixed: true });
    expect(point(b).y).toBeCloseTo(1, 6);
  });

  it('moves, fixes and removes points and constraints', () => {
    cam.sketch_reset();
    const a = JSON.parse(cam.sketch_add_point(0, 0)).id;
    const b = JSON.parse(cam.sketch_add_point(1, 1)).id;
    const c = JSON.parse(cam.sketch_add_constraint('vertical', JSON.stringify([a, b]), 0, 0)).id;
    cam.sketch_move_point(a, 2, 2);
    expect(point(a)).toMatchObject({ x: 2, y: 2 });
    cam.sketch_set_fixed(a, true);
    expect(point(a).fixed).toBe(true);
    cam.sketch_remove_constraint(c);
    expect(snapshot().constraints).toEqual([]);
    cam.sketch_remove_point(b);
    expect(snapshot().points.map(([id]) => id)).toEqual([a]);
    expect(typeof JSON.parse(cam.sketch_pump())).toBe('object');
  });

  it('rejects unknown constraint kinds', () => {
    cam.sketch_reset();
    const a = JSON.parse(cam.sketch_add_point(0, 0)).id;
    expect(() => cam.sketch_add_constraint('bogus', JSON.stringify([a]), 0, 0)).toThrow('Unknown constraint');
  });
});

describe('loading the wasm the way the page does', () => {
  const bytes = () => fs.readFileSync('pkg/rustcam_bg.wasm');
  // A fresh copy of the glue, so its one-time initialisation runs again.
  const fresh = (tag) => importSiteFile('pkg/rustcam.js', tag);

  it('streams a fetched wasm response', async () => {
    const glue = await fresh('stream');
    const response = new Response(bytes(), { headers: { 'Content-Type': 'application/wasm' } });
    await glue.default({ module_or_path: response });
    expect(JSON.parse(glue.available_profiles()).length).toBeGreaterThan(0);
  });

  it('refuses a failed fetch and a response that is not served as wasm', async () => {
    const glue = await fresh('refuse');
    await expect(glue.default({ module_or_path: new Response('missing', { status: 404 }) })).rejects.toThrow(
      'failed to fetch Wasm: 404',
    );
    // Compiling straight from the response needs the application/wasm type.
    await expect(
      glue.default({ module_or_path: new Response(bytes(), { headers: { 'Content-Type': 'text/plain' } }) }),
    ).rejects.toThrow();
    // A failed attempt doesn't stick: the next one can still succeed.
    await glue.default({ module_or_path: bytes() });
    expect(glue.default_config('cnc_mill')).toContain('tool_diameter');
  });

  it('accepts a compiled module and the older positional argument', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const glue = await fresh('module');
    glue.initSync(new WebAssembly.Module(bytes()));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('deprecated parameters'));
    const other = await fresh('positional');
    await other.default(await WebAssembly.compile(bytes()));
    expect(other.sketch_snapshot()).toContain('points');
  });
});
