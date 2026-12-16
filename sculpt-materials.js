// Procedural materials for ground and water. A material is one typed node graph (noise and scattered shapes, shaped by levels and
// combined, then colored through gradients) with a Material node that takes its color, art height and shine, plus the game-palette
// colors it is reduced to. The graph is the material's source; the controls its author publishes are what a map maker adjusts.
// The GPU evaluates the compiled graph once per texel of a 512-px repeat (engine-ground.wgsl); terrain, preview and export read that.
import gamePalette from './materials/palette.json' with {type:'json'};
import library from './materials/textures.json' with {type:'json'};
import snippets from './materials/snippets.json' with {type:'json'};

export const MATERIAL_SLOTS = 24;                  // slot 0 is "the world's ground" on a stroke; materials take slots 1 to 23 (the GPU's ground table holds 32)
export const MATERIAL_REPEAT = 512;
export const MATERIAL_CACHE_BYTES = 128 * 1024 * 1024;
export const MAX_NODES = 40, MAX_STOPS = 8, MAX_PALETTE = 32, MAX_CONTROLS = 12, MAX_FRAMES = 12, MAX_TAPPED = 4, MAX_STAGES = 4, MAX_COST = 200;
export const THUMB = 64, THUMB_STRIDE = 2;

// The palette slots the game's map art draws with: not Windows' static system colours (0-9, 246-254); 255, white,
// it does (snow and surf). The renderer's ground-art lookup keeps to these (sculpt-renderer.js), so a palette entry
// outside them is unreachable — the output stage would re-reduce its pixels to another slot — and the editor's
// pickers and recolor searches do not offer them.
export const gameArtColor = i => i >= 10 && (i < 246 || i === 255);

const P = (key, label, min, max, value, step = 0) => ({key, label, min, max, value, step});
const SEED = P('seed', 'Seed', 0, 999, 0, 1);
const NOISE = [P('size', 'Size (px)', 1, 256, 8), P('detail', 'Fine detail', 0, 1, 0), P('layers', 'Broad layers', 0, 5, 0), SEED];
// Cells, Cracks and Facets read one lattice of scattered points; Jitter is how far each point strays from its cell's middle (0 a square grid).
// Hex rows (1) shifts every other row half a cell, on an even row count, so cells are hexagons: basalt tops, honeycomb, scale plates.
const CELLS = [...NOISE, P('jitter', 'Jitter', 0, 1, .8), P('hex', 'Hex rows', 0, 1, 0, 1)];
const NOISE_KIND = {
  cells: CELLS, cracks: CELLS, facets: CELLS,
  waves: [...NOISE, P('length', 'Length (px)', 1, 256, 24), P('direction', 'Direction (°)', 0, 180, 45), P('crests', 'Crests', 0, 1, 0)],
  ridged: [P('size', 'Size (px)', 2, 256, 16), P('layers', 'Detail layers', 0, 5, 2), P('roughness', 'Detail strength', 0, 1, .5), P('sharpness', 'Sharpness', .25, 4, 1.5), SEED],
  pixel: [SEED],
};
// Each node type: its output type, inputs [key, label, accepted type], optional kinds, parameters and a line of help.
// Types: coords (where a pattern is read), gray (one number a texel) and color. An input of type any takes gray or color. A node's output
// type is fixed, follows its inputs (any) or follows its kind (a function of the node).
export const NODES = {
  warp: {code: 1, label: 'Warp', out: 'coords', inputs: [['in', 'Coordinates', 'coords'], ['by', 'By', 'gray']], kinds: {turbulence: 'Turbulence', flow: 'Curl flow', push: 'Push', snap: 'Snap'},
    params: kind => kind === 'push' ? [P('amount', 'Distance (px)', 0, 64, 8), P('direction', 'Direction (°)', 0, 360, 0)]
      : kind === 'snap' ? [P('size', 'Size (px)', 1, 128, 16), P('jitter', 'Jitter', 0, 1, .8), P('hex', 'Hex rows', 0, 1, 0, 1), SEED]
      : [P('amount', 'Amount (px)', 0, 24, 2), P('size', 'Size (px)', 1, 128, 10), P('layers', 'Broad layers', 0, 4, 0), P('axis', 'Axis balance', -1, 1, 0), SEED],
    help: 'Bends the coordinates a Noise or Scatter node reads, so its shapes lose their regular outlines; Push moves them along one Direction instead; Snap moves each to the point of the cell it falls in, so a pattern read through it is flat per cell yet keeps its broad shape (Jitter 0: square blocks). A By input scales the move: all of it where white, none where black, so one pattern can shift or break another.'},
  noise: {code: 2, label: 'Noise', out: 'gray', inputs: [['in', 'Coordinates', 'coords']],
    kinds: {smooth: 'Smooth', gradient: 'Perlin', billow: 'Billow', cells: 'Cells (Voronoi)', cracks: 'Cracks', facets: 'Facets', waves: 'Waves', ridged: 'Ridged', pixel: 'Pixel'},
    params: kind => NOISE_KIND[kind] ?? NOISE,
    help: 'A gray pattern. Color, height and masks can all read the same one. Cells is bright in each cell’s middle, Cracks is the distance to the nearest cell border (dark on the crack) and Facets gives each cell one flat value.'},
  scatter: {code: 3, label: 'Scatter', out: 'gray', inputs: [['in', 'Coordinates', 'coords'], ['density', 'Density', 'gray']],
    params: () => [P('spacing', 'Spacing (px)', 2, 64, 6), P('radius', 'Radius (px)', .25, 16, 2), P('coverage', 'Coverage', 0, 1, .5), P('jitter', 'Jitter', 0, 1.8, 1.5),
      P('hardness', 'Hardness', 0, .95, .1), P('profile', 'Profile', .25, 4, 1), P('sizeVariation', 'Size variation', 0, 1, .5), P('toneVariation', 'Tone variation', 0, 1, .3),
      P('elongation', 'Elongation', 0, 1, 0), P('direction', 'Direction (°)', 0, 180, 0), P('directionVariation', 'Direction variation', 0, 1, 1), P('rim', 'Rim', 0, 1, 0),
      P('follow', 'Follow density', 0, 1, 1), SEED],
    help: 'Scattered shapes: dots, pits, clods, pebbles, glints. Elongation narrows each into a streak (scratches, gouges, blades); Direction is measured as a Waves noise’s is, so the same number lies parallel to its streaks, and Direction variation turns each its own way. Rim hollows each shape into a bowl with a raised rim (craterlets, water-spot rings, pebble rims). A Density input thins them where it is dark.'},
  levels: {code: 4, label: 'Levels', out: 'gray', inputs: [['in', 'Input', 'gray']],
    params: () => [P('low', 'Low', -.5, 1, 0), P('high', 'High', 0, 1.5, 1), P('gamma', 'Gamma', .2, 4, 1), P('bands', 'Bands', 1, 16, 1), P('steps', 'Steps', 2, 16, 4, 1),
      P('terracing', 'Terracing', 0, 1, 0),
      P('invert', 'Invert', 0, 1, 0)],
    help: 'Stretches a pattern between Low and High. Bands folds it into mirrored repeats (1 leaves it): agate rings, contours, veins. Terracing turns it into even Steps, from smooth (0) to flat shelves with sharp risers (1): terraces, strata bands, posterized patches. The histogram shows where its values lie.'},
  combine: {code: 5, label: 'Combine', out: 'any', inputs: [['a', 'Base', 'any'], ['b', 'Layer', 'any'], ['mask', 'Mask', 'gray']],
    kinds: {mix: 'Mix', add: 'Add', multiply: 'Multiply', subtract: 'Subtract', min: 'Darker of the two', max: 'Lighter of the two', screen: 'Screen'},
    params: () => [P('amount', 'Amount', 0, 2, 1), P('offset', 'Layer offset', -1, 1, 0)],
    help: 'Combines a layer with a base, gray or color. A Mask limits where; Layer offset is subtracted from the layer first (.5 centers a noise).'},
  heightblend: {code: 6, label: 'Height blend', out: 'any', inputs: [['a', 'Base', 'any'], ['b', 'Layer', 'any'], ['ha', 'Base height', 'gray'], ['hb', 'Layer height', 'gray']],
    params: () => [P('softness', 'Softness', .01, 1, .1), P('bias', 'Layer bias', -1, 1, 0)],
    help: 'Shows the layer where its height stands above the base’s, as sand fills between stones.'},
  gradient: {code: 7, label: 'Gradient', out: 'color', inputs: [['in', 'Input', 'gray']],
    params: () => [P('ease', 'Softness', 0, 1, 0)],
    help: 'Colors a gray pattern, dark to light. A stop brighter than 1 lightens when the result multiplies another color.'},
  adjust: {code: 12, label: 'Color adjust', out: 'color', inputs: [['in', 'Color', 'any'], ['mask', 'Mask', 'gray']],
    params: () => [P('hue', 'Hue (°)', -180, 180, 0), P('saturation', 'Saturation', -1, 1, 0), P('value', 'Brightness', -1, 1, 0)],
    help: 'Turns a color’s hue, and scales its saturation and brightness; an optional Mask scales all three, so a soft mask sweeps the hue gradually: drier or greener patches over every layer at once, iridescent films. The material’s palette limits what shows; after a large change, Pick from the material.'},
  blur: {code: 13, label: 'Blur', out: 'any', inputs: [['in', 'Input', 'any']], kinds: {gaussian: 'Gaussian', directional: 'Directional'},
    params: kind => kind === 'directional' ? [P('radius', 'Radius (px)', 0, 32, 4), P('direction', 'Direction (°)', 0, 180, 0)] : [P('radius', 'Radius (px)', 0, 32, 2)],
    help: 'Softens a gray or color pattern over Radius px (0 leaves it), wrapping at the repeat; Directional smears along one line only (wind streaks, drag marks), its Direction measured as a Waves noise’s, so the same number lies parallel to its streaks: soft halos from hard masks, dirt filling cracks, smoother heights. Its input is computed over the whole repeat first: a material may use four Blur or Slope blur nodes in all.'},
  slopeblur: {code: 14, label: 'Slope blur', out: 'any', inputs: [['in', 'Input', 'any'], ['slope', 'Slope', 'gray']], params: () => [P('distance', 'Distance (px)', -32, 32, 6)],
    help: 'Smears a pattern along another pattern’s slope, downhill by Distance px (uphill when negative; 0 leaves it): melted or eroded rock, wind-swept sand, runnels. Level parts of the Slope stay put. Its inputs are computed over the whole repeat first, as a Blur’s are.'},
  light: {code: 8, label: 'Light', out: 'gray', inputs: [['in', 'Height', 'gray']],
    params: () => [P('direction', 'Direction (°)', 0, 360, 135), P('strength', 'Strength', 0, 8, 2)],
    help: 'How a height’s slopes face a light: .5 on the level, lighter toward the light. Tints color like a lit bump without real relief.'},
  cavity: {code: 9, label: 'Cavity', out: 'gray', inputs: [['in', 'Height', 'gray']],
    params: () => [P('radius', 'Radius (px)', 1, 8, 2), P('strength', 'Strength', 0, 8, 2)],
    help: 'Hollows and crests of a height: below .5 in hollows, above it on crests. Darkens crevices or lightens worn tops.'},
  constant: {code: 10, label: 'Constant', out: n => n.kind === 'color' ? 'color' : 'gray', inputs: [], kinds: {gray: 'Gray', color: 'Color'},
    params: kind => kind === 'color' ? [] : [P('value', 'Value', 0, 1, .5)], help: 'One gray value, or one color, everywhere.'},
  output: {code: 11, label: 'Material', out: null, inputs: [['color', 'Color', 'any'], ['height', 'Height', 'gray'], ['shine', 'Shine', 'gray'], ['worn', 'Worn color', 'any'], ['deposit', 'Deposit color', 'any']],
    params: () => [P('relief', 'Relief (px)', 0, 8, 0), P('wornFrom', 'Worn from', 0, 1, .2), P('wornAmount', 'Worn amount', 0, 1, 1), P('depositFrom', 'Deposit from', 0, 1, .2), P('depositAmount', 'Deposit amount', 0, 1, 1)],
    help: 'What the material is: its color, the art height the sun lights (Relief scales it; gameplay heights never change) and its shine. Where Time’s water wore the ground away, or laid sediment down, the map shows the Worn or Deposit color instead, from the erosion level set by From, as much as Amount.'},
};
export const NODE_TYPES = Object.keys(NODES);
// Whether an input that wants one type takes an output of another: any takes gray or color, and a gray input reads a color's brightness.
export const accepts = (want, got) => got != null && (want === 'any' ? got !== 'coords' : want === 'gray' ? got === 'gray' || got === 'color' : want === got);
export const nodeParams = n => NODES[n.type].params(n.kind);
export const nodeKinds = n => NODES[n.type].kinds ?? null;
export const DITHER = [P('amount', 'Palette grain', 0, 1, 1), P('spread', 'Diffusion spread', 0, 1, 0), P('tone', 'Tone response', .5, 2, 1),
  P('red', 'Red weight', .25, 2, 1), P('green', 'Green weight', .25, 2, 1), P('blue', 'Blue weight', .25, 2, 1)];

const object = x => x && typeof x === 'object' && !Array.isArray(x);
const number = (n, what) => { if (typeof n !== 'number' || !Number.isFinite(n)) throw Error(`Invalid ${what}.`); return n; };
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const text = (value, fallback, what, max = 60) => {
  const s = value ?? fallback;
  if (typeof s !== 'string' || !s.trim() || s.trim().length > max) throw Error(`${what} needs 1 to ${max} characters.`);
  return s.trim();
};
function copyStops(value) {
  const stops = value ?? [[0, 0, 0, 0], [1, 1, 1, 1]];
  if (!Array.isArray(stops) || stops.length < 2 || stops.length > MAX_STOPS) throw Error(`A gradient needs 2 to ${MAX_STOPS} stops.`);
  return stops.map(s => {
    if (!Array.isArray(s) || s.length !== 4) throw Error('A gradient stop is a position and three color numbers.');
    return [clamp(number(s[0], 'stop position'), 0, 1), ...s.slice(1).map(v => clamp(number(v, 'stop color'), 0, 2))];
  }).sort((a, b) => a[0] - b[0]);
}
// A Constant's color: one stop, kept as a gradient's stops are so the same color fields and published controls serve both.
function copyColor(value) {
  const stop = Array.isArray(value?.[0]) && value[0].length === 4 ? value[0] : [0, .5, .5, .5];
  return [[0, ...stop.slice(1).map(v => clamp(number(v, 'color'), 0, 2))]];
}
// The type each node puts out, in evaluation order, checking each connection on the way. `open`: a connection that does not fit is
// opened instead of refused (a graph that lost a node, copyNodes).
function typeNodes(ordered, {open = false} = {}) {
  const types = new Map();
  for (const n of ordered) {
    const spec = NODES[n.type];
    for (const [key, label, want] of spec.inputs) {
      const from = n.in[key]; if (from === null) continue;
      const got = types.get(from);
      if (open && (got === null || !accepts(want, got))) { n.in[key] = null; continue; }
      if (got === null) throw Error('The Material node has no output to connect.');
      if (!accepts(want, got)) throw Error(`${n.name}: ${label} needs ${want === 'any' ? 'a gray or color' : want === 'coords' ? 'a Warp node’s coordinates' : want === 'gray' ? 'a gray or color' : 'a ' + want} input.`);
    }
    types.set(n.id, typeof spec.out === 'function' ? spec.out(n) : spec.out === 'any' ? (spec.inputs.some(([k, , want]) => want === 'any' && types.get(n.in[k]) === 'color') ? 'color' : 'gray') : spec.out);
  }
  return types;
}
// Nodes in evaluation order: every node after the ones it reads. A cycle has no such order.
export function orderNodes(nodes) {
  const byId = new Map(nodes.map(n => [n.id, n])), visiting = new Set(), done = new Set(), ordered = [];
  const visit = n => {
    if (done.has(n.id)) return;
    if (visiting.has(n.id)) throw Error('That connection would make a loop.');
    visiting.add(n.id);
    for (const [key] of NODES[n.type].inputs) if (n.in[key] !== null) visit(byId.get(n.in[key]));
    visiting.delete(n.id); done.add(n.id); ordered.push(n);
  };
  for (const n of nodes) visit(n);
  return ordered;
}
export const nodeTypes = nodes => typeNodes(orderNodes(nodes));
// One node with its numbers in range. Connections are checked by copyNodes, against the whole graph.
function copyNode(n, seen) {
  if (!object(n) || !Object.hasOwn(NODES, n.type) || typeof n.id !== 'string' || !n.id || n.id.length > 40 || seen.has(n.id)) throw Error('Invalid or duplicate material node.');
  seen.add(n.id);
  // The Material node is always on: the material is what it takes (a save from when it could be turned off loads with it on).
  const spec = NODES[n.type], out = {id: n.id, type: n.type, name: text(n.name, spec.label, 'A node name'), enabled: n.type === 'output' || n.enabled !== false};
  if (spec.kinds) { out.kind = n.kind ?? Object.keys(spec.kinds)[0]; if (!Object.hasOwn(spec.kinds, out.kind)) throw Error(`Invalid ${spec.label} type.`); }
  out.params = {};
  for (const p of spec.params(out.kind)) {
    const v = clamp(number(n.params?.[p.key] ?? p.value, p.label), p.min, p.max);
    out.params[p.key] = p.step ? Math.round(v / p.step) * p.step : v;
  }
  if (n.type === 'levels' && out.params.high < out.params.low + .01) out.params.high = out.params.low + .01;
  out.in = {};
  for (const [key] of spec.inputs) { const from = n.in?.[key] ?? null; if (from !== null && typeof from !== 'string') throw Error('Invalid node connection.'); out.in[key] = from; }
  if (n.type === 'gradient') out.stops = copyStops(n.stops);
  if (n.type === 'constant' && out.kind === 'color') out.stops = copyColor(n.stops);
  if (n.x !== undefined || n.y !== undefined) { out.x = Math.round(clamp(number(n.x, 'node position'), -20000, 20000)); out.y = Math.round(clamp(number(n.y, 'node position'), -20000, 20000)); }
  return out;
}
// A node of a type or kind this build no longer has (a removed node type) is dropped, with the connections that read it, and the material
// loads without it; a connection the loss leaves of the wrong type is opened.
const removedNode = n => object(n) && typeof n.type === 'string' && (!Object.hasOwn(NODES, n.type) || (NODES[n.type].kinds && n.kind != null && !Object.hasOwn(NODES[n.type].kinds, n.kind)));
export function copyNodes(value) {
  if (!Array.isArray(value) || value.length > MAX_NODES) throw Error(`A material has at most ${MAX_NODES} nodes.`);
  const kept = value.filter(n => !removedNode(n)), dropped = kept.length < value.length;
  const seen = new Set(), nodes = kept.map(n => copyNode(n, seen));
  if (nodes.filter(n => n.type === 'output').length > 1) throw Error('A material has one Material node.');
  if (!nodes.some(n => n.type === 'output')) {
    if (nodes.length >= MAX_NODES) throw Error(`A material has at most ${MAX_NODES} nodes.`);
    nodes.push(copyNode({id: freeId(nodes, 'material'), type: 'output'}, seen));
  }
  for (const n of nodes) for (const key of Object.keys(n.in)) if (n.in[key] !== null && (!seen.has(n.in[key]) || n.in[key] === n.id)) n.in[key] = null;   // a deleted source leaves the input open
  typeNodes(orderNodes(nodes), {open: dropped});
  // A Light or Cavity node evaluates its input again at each neighbor, so chains of them multiply the work.
  const byId = new Map(nodes.map(n => [n.id, n])), depth = new Map();
  const tapDepth = n => {
    if (depth.has(n.id)) return depth.get(n.id);
    const below = Math.max(0, ...Object.values(n.in).filter(Boolean).map(id => tapDepth(byId.get(id))));
    const d = below + (['light', 'cavity'].includes(n.type) && n.enabled && n.in.in ? 1 : 0); depth.set(n.id, d); return d;
  };
  if (nodes.some(n => tapDepth(n) > 2) || nodes.filter(n => ['light', 'cavity'].includes(n.type) && n.enabled && n.in.in).length > MAX_TAPPED)
    throw Error(`A material can use ${MAX_TAPPED} Light or Cavity nodes, at most two in a chain.`);
  if (nodes.filter(n => Object.hasOwn(STAGED, n.type)).length > MAX_STAGES) throw Error(`A material can use ${MAX_STAGES} Blur or Slope blur nodes in all.`);
  const cost = materialCost(nodes);
  if (cost > MAX_COST) throw Error(`This material is too costly to draw: each pixel would evaluate ${cost} nodes, and the most is ${MAX_COST}. Feed the Light and Cavity nodes a shorter chain of nodes, or chain fewer of them.`);
  return nodes;
}
// The node evaluations a pixel of a material's repeat costs, in all its passes: each node its pass reaches once, and a Light or Cavity node
// its input's whole chain again at four neighbors (taps two deep, sixteen times). A staged Blur or Slope blur ends the chain of its staged
// inputs, which its own stage pass evaluates instead. A legal graph could cost over a thousand (a 39-node graph, a 273 ms pass at 512 px on an
// Apple M3 Pro, and seconds on a slower GPU); MAX_COST bounds it, and no library material costs over 42.
export function materialCost(nodes) {
  const byId = new Map(nodes.map(n => [n.id, n])), memo = new Map();
  const staged = n => Object.hasOwn(STAGED, n.type) && n.enabled && STAGED[n.type].every(key => n.in[key]);
  const tapped = n => ['light', 'cavity'].includes(n.type) && n.enabled && n.in.in;
  const closure = roots => {
    const seen = new Set(), visit = id => { const n = byId.get(id); if (!n || seen.has(id)) return; seen.add(id); for (const [key, from] of Object.entries(n.in)) if (from && !(staged(n) && STAGED[n.type].includes(key))) visit(from); };
    roots.forEach(visit); return seen;
  };
  const cost = ids => { let c = 0; for (const id of ids) { c++; const n = byId.get(id); if (tapped(n)) { if (!memo.has(id)) memo.set(id, 4 * cost(closure([n.in.in]))); c += memo.get(id); } } return c; };
  const out = nodes.find(n => n.type === 'output');
  return (out ? cost(closure([out.id])) : 0) + nodes.filter(staged).reduce((c, n) => c + cost(closure(STAGED[n.type].map(key => n.in[key]))), 0);
}
const freeId = (nodes, stem) => { const taken = new Set(nodes.map(n => n.id)); if (!taken.has(stem)) return stem; for (let i = 2; ; i++) if (!taken.has(`${stem}-${i}`)) return `${stem}-${i}`; };
// A new node of a type, placed by the caller. Its seed differs from its siblings', so two new Noise nodes are not the same pattern.
export function makeNode(type, nodes, props = {}) {
  const used = nodes.filter(n => n.params.seed !== undefined).map(n => n.params.seed);
  let seed = 0; while (used.includes(seed)) seed++;
  const node = copyNode({id: freeId(nodes, type), type, ...props}, new Set());
  if (node.params.seed !== undefined && props.params?.seed === undefined) node.params.seed = seed;
  return node;
}

// Starting points (materials/snippets.json): small wired groups of nodes with their numbers, like a material preset but joined to the
// graph being edited. Their nodes take fresh ids and keep their wiring to each other; an input a snippet leaves open stays open.
export const SNIPPETS = snippets;
export function snippetNodes(key, nodes, place = {x: 0, y: 0}) {
  const snippet = SNIPPETS[key]; if (!snippet) throw Error('No such starting point.');
  if (nodes.length + snippet.nodes.length > MAX_NODES) throw Error(`${snippet.name} adds ${snippet.nodes.length} nodes; a material has at most ${MAX_NODES}.`);
  const all = [...nodes], made = [], renamed = new Map();
  for (const {id, x, y, in: links, ...props} of snippet.nodes) {
    const node = makeNode(props.type, all, {...props, x: Math.round(place.x + x), y: Math.round(place.y + y)});
    renamed.set(id, node.id); all.push(node); made.push([node, links ?? {}]);
  }
  for (const [node, links] of made) for (const [key, from] of Object.entries(links)) if (from && Object.hasOwn(node.in, key)) node.in[key] = renamed.get(from);
  return made.map(([node]) => node);
}

export function copyPalette(value = []) {
  if (!Array.isArray(value) || value.length > MAX_PALETTE || value.some(n => !Number.isInteger(n) || n < 0 || n > 255)) throw Error(`A material palette holds at most ${MAX_PALETTE} game colors (0 to 255).`);
  return [...new Set(value)];
}
// The controls a material publishes: a label over one number of one node, or over a gradient's colors (param 'stops').
export function controlSpec(material, control) {
  const node = material.nodes.find(n => n.id === control.node); if (!node) return null;
  if (control.param === 'stops') return node.stops ? {node, stops: true} : null;
  const spec = nodeParams(node).find(p => p.key === control.param); if (!spec) return null;
  // The control's own range, inside the node setting's: what its author thinks a map maker should reach.
  const min = clamp(Number.isFinite(control.min) ? control.min : spec.min, spec.min, spec.max), max = clamp(Number.isFinite(control.max) ? control.max : spec.max, spec.min, spec.max);
  return {node, spec: min < max ? {...spec, min, max} : spec};
}
// The range a newly published setting starts with. A scale (a size from 1 to 256 px) gets a window about its value, a quarter to four
// times, so a small drag is a small change; any other setting gets its whole range. Its author can change either.
export function controlRange(spec, value) {
  if (!(value > 0) || !(spec.min > 0) || spec.max < 16 * spec.min) return {min: spec.min, max: spec.max};
  const nice = v => Number(v.toPrecision(2));
  return {min: clamp(nice(value / 4), spec.min, spec.max), max: clamp(nice(value * 4), spec.min, spec.max)};
}
export function copyMaterial(value) {
  if (!object(value)) throw Error('Invalid material.');
  const nodes = copyNodes(value.nodes ?? []), ids = new Set(nodes.map(n => n.id));
  const material = {source: value.source == null ? null : text(value.source, null, 'A material source', 80), seed: Math.round(clamp(number(value.seed ?? 0, 'material seed'), 0, 999)), nodes};
  if (value.frames !== undefined && !Array.isArray(value.frames)) throw Error('Invalid material frames.');
  material.frames = (value.frames ?? []).slice(0, MAX_FRAMES).map(f => ({name: text(f?.name, 'Group', 'A frame name'), nodes: [...new Set(Array.isArray(f?.nodes) ? f.nodes : [])].filter(id => ids.has(id))})).filter(f => f.nodes.length);
  if (value.controls !== undefined && !Array.isArray(value.controls)) throw Error('Invalid material controls.');
  material.controls = [];
  for (const c of (value.controls ?? []).slice(0, MAX_CONTROLS)) {
    if (!object(c) || typeof c.node !== 'string' || typeof c.param !== 'string') throw Error('Invalid material control.');
    const control = {label: text(c.label, 'Control', 'A control name'), node: c.node, param: c.param};
    if (c.param !== 'stops' && c.min !== undefined && c.max !== undefined) { control.min = number(c.min, 'A control’s range'); control.max = number(c.max, 'A control’s range'); }
    else if (c.param !== 'stops') {   // one saved before controls had ranges takes the range a new control starts with, so an untouched copy still equals the library's
      const target = controlSpec(material, control);
      if (target) Object.assign(control, controlRange(nodeParams(target.node).find(p => p.key === c.param), target.node.params[c.param]));
    }
    if (controlSpec(material, control) && !material.controls.some(o => o.node === control.node && o.param === control.param)) material.controls.push(control);
  }
  material.palette = copyPalette(value.palette);
  if (value.dither !== undefined && !object(value.dither)) throw Error('Invalid palette settings.');
  material.dither = Object.fromEntries(DITHER.map(p => [p.key, clamp(number(value.dither?.[p.key] ?? p.value, p.label), p.min, p.max)]));
  return material;
}
export const blankMaterial = () => copyMaterial({nodes: [
  {id: 'noise', type: 'noise', x: 0, y: 0}, {id: 'gradient', type: 'gradient', in: {in: 'noise'}, stops: [[0, .35, .35, .35], [1, .6, .6, .6]], x: 240, y: 0},
  {id: 'material', type: 'output', in: {color: 'gradient'}, x: 480, y: 0}]});
// Another material like this one: every seeded node moves together.
export const reseedMaterial = material => ({...material, seed: (material.seed + 1 + Math.floor(Math.random() * 997)) % 1000});
export const paletteRgb = index => gamePalette.indexed[index];

// The states a material draws besides its color, in cache order: the Material node's Worn and Deposit inputs that are connected.
export const MATERIAL_STATES = ['worn', 'deposit'];
// The roles a material of the map may hold besides the world's ground and water: [flag, world.materials key, what it is]. Each surface reads
// its role's material (engine-frag.wgsl); a material holds one role at most.
export const MAP_ROLES = [['worldHigh', 'high', 'highland ground'], ['worldRock', 'rock', 'rock'], ['worldSlope', 'slope', 'slope cover'], ['worldDebris', 'debris', 'debris'],
  ['worldBeach', 'beach', 'beach'], ['worldFringe', 'fringe', 'margin fringe'], ['worldBody', 'body', 'margin body'],
  ['worldCrystal', 'crystal', 'crystal']];
const ROLE_NAMES = {worldGround: 'ground', worldWater: 'water', ...Object.fromEntries(MAP_ROLES.map(([r, , what]) => [r, what]))};
// A material may instead draw one of the world's surface layers (docs/SURFACE_LAYERS.md): its worldLayer is that layer's id.
export const roleOf = m => Object.keys(ROLE_NAMES).find(r => m?.[r] === true) ?? (m?.worldLayer ? 'worldLayer' : null);
export const roleName = role => role === 'worldLayer' ? 'surface layer' : ROLE_NAMES[role] ?? '';
const roleCount = m => Object.keys(ROLE_NAMES).filter(r => m[r] === true).length + (m.worldLayer ? 1 : 0);
// Only a ground draws them (the world's ground, highland ground, a stroke's material): water and the world's other surfaces never read a state.
export const materialStatesApply = m => !m.worldWater && !MAP_ROLES.slice(1).some(([r]) => m[r]);
export const materialStates = material => { const out = material.nodes.find(n => n.type === 'output'); return materialStatesApply(material) ? MATERIAL_STATES.filter(k => out.enabled && out.in[k]) : []; };
// The compiled graph: nodes in evaluation order, each an instruction of codes, links and numbers for the materialGraphs buffer.
export const STEP_STRIDE = 288, PROGRAM_BYTES = 16 + MAX_NODES * STEP_STRIDE;
export function compileMaterial(material) {
  const nodes = orderNodes(material.nodes), types = typeNodes(nodes), index = new Map(nodes.map((n, i) => [n.id, i]));
  const instructions = nodes.map(n => {
    const spec = NODES[n.type], kinds = spec.kinds ? Object.keys(spec.kinds) : [];
    const links = spec.inputs.map(([key]) => index.get(n.in[key]) ?? -1); while (links.length < 4) links.push(-1);   // the Material node's fifth (Deposit) is read only by programSource
    const args = spec.params(n.kind).map(p => n.params[p.key] + (p.key === 'seed' ? material.seed : 0));
    if (n.type === 'gradient') args.push(n.stops.length, ...n.stops.flat());
    if (n.type === 'constant' && n.kind === 'color') args.push(...n.stops[0].slice(1));
    return {type: n.type, kind: n.kind ?? '', code: [spec.code, n.enabled ? 1 : 0, Math.max(0, kinds.indexOf(n.kind)), types.get(n.id) === 'color' ? 1 : 0], links, args, out: types.get(n.id)};
  });
  return {nodes, instructions, index};
}
// Pipeline identity is the graph's shape and node types, never a number a control changes.
export const programKey = program => JSON.stringify(program.instructions.map(i => [i.type, i.kind, i.code[1], i.links]));
// Stages: a node that needs its input's values over the whole repeat (Blur, Slope blur) has that input computed first, into a
// stage of its own; its pass (a blur, a slope smear, a copy) writes the stage's layer, and the passes after it read the layer instead of the branch
// behind it. STAGED lists the inputs each such node computes in its stage; it is staged once it is on and those are wired. A pass reads
// earlier stages only where its own nodes reach one (auto layouts leave out a texture a pass never reads, so the cache binds it only then).
const STAGED = {blur: ['in'], slopeblur: ['in', 'slope']};
// Whether a material needs the stage textures: one of its staged nodes is on and wired.
export const materialStaged = material => stagePlan(compileMaterial(material)).stages.length > 0;
export function stagePlan(program) {
  const list = program.instructions, keys = i => NODES[list[i].type].inputs.map(([key]) => key), staged = i => STAGED[list[i].type] ?? [];
  const linksOf = i => staged(i).map(key => list[i].links[keys(i).indexOf(key)]);
  const steps = list.map((_, i) => i).filter(i => staged(i).length && list[i].code[1] && linksOf(i).every(l => l >= 0)), stage = new Map(steps.map((i, k) => [i, k]));
  // The nodes the values at one point need: a staged node's staged inputs come from its stage, so the walk stops there.
  const closure = (...roots) => {
    const seen = new Set(), visit = k => { if (k < 0 || seen.has(k)) return; seen.add(k); list[k].links.forEach((l, j) => { if (!stage.has(k) || !staged(k).includes(keys(k)[j])) visit(l); }); };
    roots.forEach(visit); return [...seen].sort((a, b) => a - b);
  };
  const reads = indices => indices.some(k => stage.has(k)), out = list.findIndex(n => n.type === 'output');
  return {stages: steps.map(i => ({step: i, type: list[i].type, kind: list[i].kind, links: linksOf(i)})), stage, closure, out, mainReads: reads(closure(out)), stageReads: steps.map(i => reads(closure(...linksOf(i))))};
}
// The Noise node's kinds, in the order of NODES.noise.kinds: one noise at one size, in 0 to 1. extra: jitter and hex rows for the cell types;
// length over the node's size, direction and crests for waves.
const CELL = 'let n=max(1.0,round(graphPeriod/size));var c:GraphCell;if(extra.y>0.0){c=graphHexCell(graphPos(p),n,salt,extra.x);}else{c=graphCell(graphPos(p)/graphPeriod*n,n,salt,extra.x);}';
const NOISE_BASIS = [
  'return clamp(.5+.5*smoothNoise(p,size,salt),0.0,1.0);',
  'return clamp(.5+.65*gradientNoise(p,size,salt),0.0,1.0);',
  'return clamp(abs(gradientNoise(p,size,salt))*1.8,0.0,1.0);',
  CELL + 'return clamp(1.0-c.radius,0.0,1.0);',
  CELL + 'return clamp(c.edge*2.0,0.0,1.0);',
  CELL + 'return cellHash(c.id+salt+97.0).x;',
  `let ratio=extra.x;let angle=extra.y*.01745329252;let offset=vec2f(cos(angle),-sin(angle))*size*.35;
 let base=waveBase(p,size,ratio,extra.y,salt);if(extra.z<=0.0){return clamp(base,0.0,1.0);}
 let slope=.5+(waveBase(p+offset,size,ratio,extra.y,salt)-waveBase(p-offset,size,ratio,extra.y,salt))/.7;
 return clamp(mix(base,slope,extra.z),0.0,1.0);`,
];
// A kind's functions. A driver inlines every call, so a function that switched on the kind would put all seven in the pipeline at each of a
// node's calls, and a graph's compile grew to tens of seconds. The kind is part of programKey, so writing it here adds no pipelines. For the
// same reason the base layer is the loop's first round, not a call of its own.
const noiseSource = k => `fn noiseBasis${k}(p:vec2f,size:f32,salt:f32,extra:vec3f)->f32{
 ${NOISE_BASIS[k]}
}
// Broad layers add the same noise at twice the size and twice the weight, a layer at a time, so the slider is continuous.
fn noiseLayers${k}(p:vec2f,size:f32,layers:f32,salt:f32,wave:vec3f)->f32{
 var sum=0.0;var total=0.0;
 for(var i=0u;i<=5u;i++){let amount=select(clamp(layers-f32(i)+1.0,0.0,1.0),1.0,i==0u);if(amount<=0.0){break;}
  let scale=exp2(f32(i));let weight=scale*amount;sum+=noiseBasis${k}(p,size*scale,salt,wave)*weight;total+=weight;}
 return sum/total;
}
// Noise: size, detail, broad layers, seed, then jitter for the cell types, or length, direction and crests for waves. Detail mixes in a
// layer at half the size.
fn nNoise${k}(s:MaterialStep,q:vec2f)->vec4f{
 let size=arg(s,0u);let salt=seeded(379.0,arg(s,3u));
 let wave=${k === 6 ? 'vec3f(arg(s,4u)/max(size,.001),arg(s,5u),arg(s,6u))' : 'vec3f(arg(s,4u),arg(s,5u),0)'};
 let a=noiseLayers${k}(q,size,arg(s,2u),salt,wave);
 if(arg(s,1u)<=0.0){return vec4f(a);}
 return vec4f(mix(a,noiseLayers${k}(q+vec2f(17,39),size/2.0,arg(s,2u),salt,wave),arg(s,1u)));
}
`;
// The WGSL for a compiled graph: one line a node, in order. A Light or Cavity node reads its height at four neighbors through a
// function that evaluates that height's own branch at another point. With Blurs, `stages` is the source of a third module: one entry
// point a stage that computes its node's inputs (stageN), and the passes that make a stage's layer (blurPass, slopePass).
export function programSource(program, thumbnails = false) {
  const list = program.instructions, {stages, stage, closure, out} = stagePlan(program);
  // A gray input wired to a color reads its brightness (graphGray); every other input reads its source as it is.
  const read = (i, k) => { const from = list[i].links[k]; return NODES[list[i].type].inputs[k][2] === 'gray' && list[from].out === 'color' ? `graphGray(v${from})` : `v${from}`; };
  const call = (i, point) => {
    const {type, kind, code, links} = list[i], s = `s${i}`, value = (k, fallback) => links[k] < 0 ? fallback : read(i, k);
    const coords = links[0] < 0 ? point : `v${links[0]}.xy`, tapped = links[0] >= 0;
    if (!code[1]) return type === 'warp' ? `vec4f(${coords},0,0)` : ['noise', 'scatter', 'constant', 'output'].includes(type) ? 'vec4f(0)' : ['light', 'cavity'].includes(type) ? 'vec4f(.5)' : value(0, 'vec4f(0)');
    const taps = step => ['+vec2f(' + step + ',0)', '-vec2f(' + step + ',0)', '+vec2f(0,' + step + ')', '-vec2f(0,' + step + ')'].map(d => `tap${i}(${point}${d})`).join(',');
    switch (type) {
      case 'warp': return `${kind === 'flow' ? 'nFlow' : kind === 'push' ? 'nPush' : kind === 'snap' ? 'nSnap' : 'nWarp'}(${s},${coords},${value(1, 'vec4f(1)')})`;
      case 'noise': return `${kind === 'ridged' ? 'nRidged' : kind === 'pixel' ? 'nPixel' : 'nNoise' + code[2]}(${s},${coords})`;
      case 'scatter': return `nScatter(${s},${coords},${value(1, 'vec4f(1)')},${links[1] >= 0})`;
      case 'levels': return `nLevels(${s},${value(0, 'vec4f(0)')})`;
      case 'combine': return `nCombine(${s},${value(0, 'vec4f(0)')},${value(1, 'vec4f(0)')},${value(2, 'vec4f(1)')})`;
      case 'heightblend': return `nHeightBlend(${s},${value(0, 'vec4f(0)')},${value(1, 'vec4f(0)')},${value(2, 'vec4f(0)')},${value(3, 'vec4f(0)')})`;
      case 'gradient': return `nGradient(${s},${value(0, 'vec4f(0)')})`;
      case 'adjust': return `nAdjust(${s},${value(0, 'vec4f(0)')},${value(1, 'vec4f(1)')})`;
      case 'light': return tapped ? `nLight(${s},${taps('1.0')})` : 'vec4f(.5)';
      case 'cavity': return tapped ? `nCavity(${s},${read(i, 0)}.x,${taps(`arg(${s},0u)`)})` : 'vec4f(.5)';
      case 'blur': return stage.has(i) ? `stageAt(${stage.get(i)},${point})` : 'vec4f(0)';
      case 'slopeblur': return stage.has(i) ? `stageAt(${stage.get(i)},${point})` : value(0, 'vec4f(0)');
      case 'constant': return kind === 'color' ? `vec4f(arg(${s},0u),arg(${s},1u),arg(${s},2u),1)` : `vec4f(arg(${s},0u))`;
      default: return 'vec4f(0)';
    }
  };
  // The noise kinds the graph runs; a thumbnail shows coordinates on a cell pattern (3).
  const noises = [...new Set([...list.filter(n => n.type === 'noise' && n.code[1] && n.code[2] < NOISE_BASIS.length).map(n => n.code[2]), ...(thumbnails ? [3] : [])])].sort((a, b) => a - b);
  const lines = indices => indices.map(i => `let s${i}=node(${i}u);let v${i}=${call(i, 'point')};`).join('\n');
  const taps = (stages.length ? STAGE_READ : '') + noises.map(noiseSource).join('') + list.map((n, i) => ['light', 'cavity'].includes(n.type) && n.code[1] && n.links[0] >= 0 ? `fn tap${i}(point:vec2f)->f32{\n${lines(closure(n.links[0]))}\nreturn ${read(i, 0)}.x;\n}` : '').filter(Boolean).join('\n');
  const all = lines(list.map((_, i) => i)), o = list[out].links;
  // A Slope blur's stage keeps its input's color and its slope's gray in one texel (alpha).
  const stored = st => st.type === 'slopeblur' ? `vec4f(v${st.links[0]}.rgb,${read(st.step, 1)}.x)` : `v${st.links[0]}`;
  const stageSource = stages.length ? `@group(1) @binding(1) var<uniform> groundJob:vec4u;
@group(1) @binding(4) var stageOut:texture_storage_2d<rgba32float,write>;
@group(1) @binding(5) var blurSrc:texture_2d<f32>;
${stages.map((st, k) => `@compute @workgroup_size(8,8)
fn stage${k}(@builtin(global_invocation_id) id:vec3u){
 if(any(id.xy>=textureDimensions(stageOut))){return;}
 graphPeriod=f32(textureDimensions(stageOut).x);graphRow=groundJob.z;let point=vec2f(id.xy);
${lines(closure(...st.links))}
 textureStore(stageOut,vec2i(id.xy),${stored(st)});
}`).join('\n')}
${BLUR_PASS}
${SLOPE_PASS}
${DIR_PASS}` : null;
  if (thumbnails) {
    const store = list.map((n, i) => n.type === 'output' ? '' : `textureStore(thumbOut,vec2i(id.xy),${i},vec4f(${n.out === 'coords' ? `vec3f(noiseBasis3(v${i}.xy,24.0,379.0,vec3f(.8,0,0)))` : n.out === 'color' ? `v${i}.rgb` : `vec3f(v${i}.x)`},1));`).join('\n');
    return {taps, main: `@group(1) @binding(0) var thumbOut:texture_storage_2d_array<rgba8unorm,write>;
@group(1) @binding(1) var<uniform> groundJob:vec4u;
@compute @workgroup_size(8,8)
fn thumbMain(@builtin(global_invocation_id) id:vec3u){
 if(any(id.xy>=textureDimensions(thumbOut))){return;}
 graphPeriod=f32(groundJob.x);graphRow=groundJob.z;let point=vec2f(id.xy*groundJob.y);
${all}
${store}
}`, stages: stageSource};
  }
  return {taps, main: `@group(1) @binding(0) var groundOut:texture_storage_2d_array<rgba16float,write>;
@group(1) @binding(2) var heightOut:texture_storage_2d_array<r32float,write>;
@group(1) @binding(1) var<uniform> groundJob:vec4u;
@compute @workgroup_size(8,8)
fn groundMain(@builtin(global_invocation_id) id:vec3u){
 if(any(id.xy>=textureDimensions(groundOut))){return;}
 graphPeriod=f32(textureDimensions(groundOut).x);graphRow=groundJob.z;let point=vec2f(id.xy);
${lines(closure(out))}
 var color=${o[0] < 0 ? 'vec3f(.5)' : `v${o[0]}.rgb`};${o[3] >= 0 ? `if(groundJob.w==1u){color=v${o[3]}.rgb;}` : ''}${o[4] >= 0 ? `if(groundJob.w==2u){color=v${o[4]}.rgb;}` : ''}let height=${o[1] < 0 ? '0.0' : `${read(out, 1)}.x*arg(s${out},0u)`};let shine=${o[2] < 0 ? '0.0' : `clamp(${read(out, 2)}.x,0.0,1.0)`};
 textureStore(groundOut,vec2i(id.xy),i32(groundJob.y),vec4f(color,shine));
 textureStore(heightOut,vec2i(id.xy),i32(groundJob.y),vec4f(height,0,0,1));
}`, stages: stageSource};
}
// A stage's value at a point: its blurred repeat, wrapped, read between texels where a Light or Cavity asks at a fraction.
const STAGE_READ = `@group(1) @binding(3) var stageIn:texture_2d_array<f32>;
fn stageAt(k:i32,p:vec2f)->vec4f{
 let n=vec2i(textureDimensions(stageIn).xy);let c=floor(p);let f=p-c;let i=vec2i(c);
 let a=textureLoad(stageIn,(i%n+n)%n,k,0);if(all(f==vec2f(0))){return a;}
 let b=textureLoad(stageIn,((i+vec2i(1,0))%n+n)%n,k,0);let d=textureLoad(stageIn,((i+vec2i(0,1))%n+n)%n,k,0);let e=textureLoad(stageIn,((i+vec2i(1,1))%n+n)%n,k,0);
 return mix(mix(a,b,f.x),mix(d,e,f.x),f.y);
}
`;
// One direction of a Gaussian blur (groundJob.x: 0 across, 1 down) of the Blur at step groundJob.w, wrapping at the repeat. Its Radius is
// twice the Gaussian's sigma; below a twentieth of a pixel the input passes unchanged.
const BLUR_PASS = `@compute @workgroup_size(8,8)
fn blurPass(@builtin(global_invocation_id) id:vec3u){
 let n=vec2i(textureDimensions(blurSrc));let p=vec2i(id.xy);if(any(p>=n)){return;}
 graphRow=groundJob.z;let sigma=arg(node(groundJob.w),0u)*.5;
 if(sigma<.05){textureStore(stageOut,p,textureLoad(blurSrc,p,0));return;}
 let dir=select(vec2i(0,1),vec2i(1,0),groundJob.x==0u);let r=min(i32(ceil(sigma*3.0)),48);
 var sum=vec4f(0);var total=0.0;
 for(var k=-r;k<=r;k++){let w=exp(-f32(k*k)/(2.0*sigma*sigma));sum+=textureLoad(blurSrc,((p+dir*k)%n+n)%n,0)*w;total+=w;}
 textureStore(stageOut,p,sum/total);
}`;
// A Directional Blur's pass: a Gaussian (sigma half the Radius) along one line, read between texels, wrapping. Direction is a Waves
// noise's (across its crests), so the smear runs a quarter turn from it, parallel to that noise's streaks.
const DIR_PASS = `@compute @workgroup_size(8,8)
fn dirPass(@builtin(global_invocation_id) id:vec3u){
 let n=vec2i(textureDimensions(blurSrc));let p=vec2i(id.xy);if(any(p>=n)){return;}
 graphRow=groundJob.z;let s=node(groundJob.w);let sigma=arg(s,0u)*.5;
 if(sigma<.05){textureStore(stageOut,p,textureLoad(blurSrc,p,0));return;}
 let a=(arg(s,1u)+90.0)*.01745329252;let d=vec2f(cos(a),-sin(a));let r=min(i32(ceil(sigma*3.0)),48);
 var sum=vec4f(0);var total=0.0;
 for(var k=-r;k<=r;k++){let w=exp(-f32(k*k)/(2.0*sigma*sigma));sum+=slopeSrc(vec2f(p)+d*f32(k))*w;total+=w;}
 textureStore(stageOut,p,sum/total);
}`;
// A Slope blur's pass: from each texel, steps up its slope (the stage's alpha) by Distance in all, averaging its input (the stage's
// color) along the way, so a value travels downhill from where it lies; uphill when Distance is negative. Where the slope is level the walk stays put. The layer keeps the same gray in
// every channel, as a gray value does.
const SLOPE_PASS = `fn slopeSrc(p:vec2f)->vec4f{
 let n=vec2i(textureDimensions(blurSrc));let c=floor(p);let f=p-c;let i=vec2i(c);
 let a=textureLoad(blurSrc,(i%n+n)%n,0);let b=textureLoad(blurSrc,((i+vec2i(1,0))%n+n)%n,0);
 let d=textureLoad(blurSrc,((i+vec2i(0,1))%n+n)%n,0);let e=textureLoad(blurSrc,((i+vec2i(1,1))%n+n)%n,0);
 return mix(mix(a,b,f.x),mix(d,e,f.x),f.y);
}
@compute @workgroup_size(8,8)
fn slopePass(@builtin(global_invocation_id) id:vec3u){
 let n=vec2i(textureDimensions(blurSrc));let p=vec2i(id.xy);if(any(p>=n)){return;}
 graphRow=groundJob.z;let distance=arg(node(groundJob.w),0u);let here=textureLoad(blurSrc,p,0);
 if(abs(distance)<.05){textureStore(stageOut,p,vec4f(here.rgb,here.r));return;}
 let steps=24;let step=distance/f32(steps);var q=vec2f(p);var sum=here;
 for(var k=0;k<steps;k++){
  let g=.5*vec2f(slopeSrc(q+vec2f(1,0)).a-slopeSrc(q-vec2f(1,0)).a,slopeSrc(q+vec2f(0,1)).a-slopeSrc(q-vec2f(0,1)).a);let m=length(g);
  q+=g/max(m,1e-6)*step*smoothstep(0.0,.01,m);sum+=slopeSrc(q);
 }
 let c=sum/f32(steps+1);textureStore(stageOut,p,vec4f(c.rgb,c.r));
}`;
// The most a material's art height can rise or fall, by interval arithmetic over its graph: the renderer reserves that much relief.
export function materialReliefBound(material) {
  const values = new Map(), add = (a, b) => [a[0] + b[0], a[1] + b[1]], sub = (a, b) => [a[0] - b[1], a[1] - b[0]];
  const mul = (a, b) => { const v = [a[0] * b[0], a[0] * b[1], a[1] * b[0], a[1] * b[1]]; return [Math.min(...v), Math.max(...v)]; }, mix = (a, b, w) => add(a, mul(sub(b, a), w));
  let height = [0, 0];
  for (const n of orderNodes(material.nodes)) {
    const get = (key, fallback = [0, 0]) => values.get(n.in[key]) ?? fallback, p = n.params; let v = [0, 1];
    if (!n.enabled) v = ['noise', 'scatter', 'constant'].includes(n.type) ? [0, 0] : ['light', 'cavity'].includes(n.type) ? [.5, .5] : get(Object.keys(n.in)[0]);
    else switch (n.type) {
      case 'constant': v = n.kind === 'color' ? [Math.min(...n.stops[0].slice(1)), Math.max(...n.stops[0].slice(1))] : [p.value, p.value]; break;
      case 'gradient': { const all = n.stops.flatMap(s => s.slice(1)); v = [Math.min(...all), Math.max(...all)]; break; }
      case 'heightblend': { const a = get('a'), b = get('b'); v = [Math.min(a[0], b[0]), Math.max(a[1], b[1])]; break; }
      case 'blur': case 'slopeblur': v = get('in'); break;
      case 'adjust': { const a = get('in'); v = [Math.min(0, a[0]), Math.max(a[1], a[1] * (1 + Math.max(0, p.value)))]; break; }   // a turn keeps the brightest channel
      case 'combine': {
        const a = get('a'), q = sub(get('b'), [p.offset, p.offset]), w = mul([p.amount, p.amount], get('mask', [1, 1]));
        v = n.kind === 'add' ? add(a, mul(q, w)) : n.kind === 'subtract' ? sub(a, mul(q, w)) : n.kind === 'multiply' ? mul(a, mix([1, 1], q, w))
          : n.kind === 'min' ? mix(a, [Math.min(a[0], q[0]), Math.min(a[1], q[1])], w) : n.kind === 'max' ? mix(a, [Math.max(a[0], q[0]), Math.max(a[1], q[1])], w)
          : n.kind === 'screen' ? mix(a, sub([1, 1], mul(sub([1, 1], a), sub([1, 1], q))), w) : mix(a, q, w);
        break;
      }
      case 'output': height = mul(get('height'), [p.relief, p.relief]); break;
    }
    values.set(n.id, v);
  }
  return Math.max(...height.map(Math.abs));
}
// A rough color for a material where no GPU is at hand (the minimap's first picture): the middle of the gradient nearest its output.
export function materialTint(material) {
  const byId = new Map(material.nodes.map(n => [n.id, n]));
  let node = byId.get(material.nodes.find(n => n.type === 'output').in.color);
  for (let hops = 0; node && !node.stops && hops < MAX_NODES; hops++) node = byId.get(node.in.a ?? node.in.in ?? node.in.b);
  if (!node?.stops) return [.5, .5, .5];
  return [1, 2, 3].map(c => Math.min(1, node.stops.reduce((sum, stop) => sum + stop[c], 0) / node.stops.length));
}
// A material's own color (the owner's decision of 2026-11-16: one color a map maker sets, or every step an author sets): the gradients and
// color constants its color comes from (colorSources: what the Material node's Color, Worn and Deposit inputs read through inputs that
// carry a color, not those that scale or offset one: a Multiply's, Add's or Subtract's layer), and their mean (materialColor).
const COLOR_INPUTS = {heightblend: ['a', 'b'], adjust: ['in'], blur: ['in'], slopeblur: ['in']};
export function colorSources(material) {
  const byId = new Map(material.nodes.map(n => [n.id, n])), out = material.nodes.find(n => n.type === 'output'), seen = new Set(), sources = [];
  const visit = id => {
    const n = byId.get(id); if (!n || seen.has(id)) return; seen.add(id);
    if (n.type === 'gradient' || (n.type === 'constant' && n.kind === 'color')) { sources.push(n); return; }
    const inputs = n.type === 'combine' ? ['a', ...(['mix', 'min', 'max', 'screen'].includes(n.kind ?? 'mix') ? ['b'] : [])] : COLOR_INPUTS[n.type] ?? [];
    for (const k of inputs) if (n.in?.[k]) visit(n.in[k]);
  };
  for (const k of ['color', 'worn', 'deposit']) if (out?.in?.[k]) visit(out.in[k]);
  return sources;
}
export function materialColor(material) {
  const sources = colorSources(material); if (!sources.length) return [.5, .5, .5];
  return [1, 2, 3].map(c => Math.min(1, sources.reduce((sum, n) => sum + n.stops.reduce((t, s) => t + s[c], 0) / n.stops.length, 0) / sources.length));
}
// The material moved to a color: every color step moves by the same amount (each keeps its difference from the others, its grain), so
// the material's color becomes `rgb` ([0, 1] each); a palette it is reduced to moves with it, each color to the game color nearest its
// moved one. The steps stay editable one by one in their nodes.
// `from` is the color it is moved from: its graph's (materialColor) by default; the editor passes the color the GPU draws it in
// (sculpt-renderer.js drawnColor), so the drawn color lands on the one picked.
export function recolorMaterial(material, rgb, from = materialColor(material)) {
  const sources = new Set(colorSources(material).map(n => n.id)); if (!sources.size) return material;
  const now = from, d = rgb.map((v, i) => clamp(v, 0, 1) - now[i]), copy = structuredClone(material);
  for (const n of copy.nodes) if (sources.has(n.id)) n.stops = n.stops.map(s => [s[0], ...s.slice(1).map((v, i) => clamp(v + d[i], 0, 2))]);
  if (copy.palette.length >= 2) copy.palette = [...new Set(copy.palette.map(index => nearestGameColor(gamePalette.indexed[index].map((v, i) => v + d[i] * 255))))];
  return copy;
}
function nearestGameColor(rgb) {
  let best = 0, distance = Infinity;
  gamePalette.indexed.forEach((c, i) => { if (!gameArtColor(i)) return; const e = (c[0] - rgb[0]) ** 2 + (c[1] - rgb[1]) ** 2 + (c[2] - rgb[2]) ** 2; if (e < distance) { distance = e; best = i; } });
  return best;
}
// What decides a material's art height (the bake, the geometry and the solid read it: engine-common.wgsl materialRelief): its seed, its
// Relief, and every node its Material node's Height input reads, directly or through others. Two materials with the same key have the same
// height in every pixel, whatever their colors (sculpt.js editMaterials: an edit that leaves it redraws only the color pass).
export function materialHeightKey(m) {
  const byId = new Map(m.nodes.map(n => [n.id, n])), out = m.nodes.find(n => n.type === 'output'), seen = new Set(), upstream = [];
  const visit = id => { const n = byId.get(id); if (!n || seen.has(id)) return; seen.add(id); upstream.push(n); for (const v of Object.values(n.in ?? {})) for (const k of [v].flat()) if (k != null) visit(k); };
  if (out?.in?.height) visit(out.in.height);
  const node = ({name, x, y, ...n}) => n;
  return JSON.stringify([m.seed, out?.in?.height ? out.params?.relief : 0, upstream.map(node).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)]);
}
// What decides a material's pixels: not its name, its layout or which controls it publishes.
export const materialRenderKey = m => JSON.stringify([m.seed, m.nodes.map(({name, x, y, ...n}) => n), m.palette, m.dither]);
// The selected node alone, as the material's color: the same graph and renderer, never saved.
export function soloMaterial(material, id) {
  const node = material.nodes.find(n => n.id === id); if (!node || node.type === 'output') return material;
  const nodes = structuredClone(material.nodes), out = nodes.find(n => n.type === 'output');
  let source = id;
  if (nodeTypes(nodes).get(id) === 'coords') { source = freeId(nodes, 'solo'); nodes.push({id: source, type: 'noise', kind: 'cells', params: {size: 24}, in: {in: id}}); }
  out.in = {color: source, height: null, shine: null};
  return {...copyMaterial({...material, nodes, palette: [], controls: [], frames: []}), dither: {...material.dither, amount: 0}};
}

// A map's materials: each in a slot 1 to 15, one of them the world's ground and one its water.
const nameOf = name => text(name, null, 'A material name', 80);
export function copyMaterials(value) {
  if (value == null) return null;
  if (!Array.isArray(value) || value.length >= MATERIAL_SLOTS) throw Error(`A map holds at most ${MATERIAL_SLOTS - 1} materials.`);
  const slots = new Set(), keys = new Set();
  const list = value.map(m => {
    if (!object(m) || !Number.isInteger(m.slot) || m.slot < 1 || m.slot >= MATERIAL_SLOTS || slots.has(m.slot)) throw Error(`A material needs its own slot, 1 to ${MATERIAL_SLOTS - 1}.`);
    slots.add(m.slot); const key = m.key ?? null;
    if (key !== null && (typeof key !== 'string' || !key.trim() || key.length > 80 || keys.has(key))) throw Error('Material keys must be unique nonempty strings.');
    if (key) keys.add(key);
    const layer = typeof m.worldLayer === 'string' && m.worldLayer.trim() && m.worldLayer.length <= 80 ? m.worldLayer : null;
    return {slot: m.slot, name: nameOf(m.name), key, worldGround: m.worldGround === true, worldWater: m.worldWater === true, ...Object.fromEntries(MAP_ROLES.filter(([role]) => m[role] === true).map(([role]) => [role, true])), ...(layer ? {worldLayer: layer} : {}), ...copyMaterial(m)};
  }).sort((a, b) => a.slot - b.slot);
  for (const role of ['worldGround', 'worldWater', ...MAP_ROLES.map(([role]) => role)]) if (list.filter(m => m[role]).length > 1) throw Error(`Only one material can be the world’s ${roleName(role)}.`);
  for (const [role, , what] of MAP_ROLES) if (list.some(m => m[role] && roleCount(m) > 1)) throw Error(`The world’s ${what} is a material of its own.`);
  if (list.some(m => m.worldLayer && roleCount(m) > 1)) throw Error('A surface layer’s material is a material of its own.');
  if (new Set(list.filter(m => m.worldLayer).map(m => m.worldLayer)).size !== list.filter(m => m.worldLayer).length) throw Error('Only one material can draw a surface layer.');
  if (list.some(m => m.worldGround && m.worldWater)) throw Error('The world’s ground and its water are two materials.');
  return list;
}
// A library entry is a material, or one `like` another, either with its own Color (`color`, recolorMaterial): a world's soil, snow, moss,
// sand, base band and colored rock types are its graphs with the world's color, so a revision of the graph reaches every world.
const libraryEntry = (key, {like, color, ...m}) => {
  const hex = /^#[0-9a-f]{6}$/i.test(color ?? '');
  if (like == null) { if (color != null && !hex) throw Error(`Library material ${key}: color is #rrggbb.`); }
  else if (!library[like] || library[like].like != null || !hex) throw Error(`Library material ${key}: like names a material of the library and color is #rrggbb.`);
  const {color: _, ...graph} = like == null ? m : library[like], base = copyMaterial({...graph, name: m.name ?? graph.name});
  return {name: nameOf(m.name ?? graph.name), ...copyMaterial({...(hex ? recolorMaterial(base, [1, 3, 5].map(i => parseInt(color.slice(i, i + 2), 16) / 255)) : base), source: key})};
};
export const LIBRARY = Object.fromEntries(Object.entries(library).map(([key, m]) => [key, libraryEntry(key, m)]));
const freeSlot = list => { for (let slot = 1; slot < MATERIAL_SLOTS; slot++) if (!list.some(m => m.slot === slot)) return slot; throw Error(`A map holds at most ${MATERIAL_SLOTS - 1} materials.`); };
const uniqueName = (list, name) => { const taken = new Set(list.map(m => m.name)); if (!taken.has(name)) return name; for (let n = 2; ; n++) if (!taken.has(`${name} ${n}`)) return `${name} ${n}`; };
export function addMaterial(list, material, name = 'Material') {
  const slot = freeSlot(list), added = {slot, name: uniqueName(list, nameOf(name)), key: null, worldGround: false, worldWater: false, ...copyMaterial(material)};
  return {slot, materials: [...list, added].sort((a, b) => a.slot - b.slot)};
}
// Every map has a ground and a water material. Where a list lacks one (a scene, an older save), the library's is added; when the list
// is full, the first material that is not the other role takes it.
const ROLES = [['worldGround', 'ground'], ['worldWater', 'water']];
const libraryFor = (config, which) => LIBRARY[config.materials?.[which]] ?? LIBRARY[`green-${which}`];
function withGroundAndWater(list, config) {
  for (const [role, which] of ROLES) {
    if (list.some(m => m[role])) continue;
    const preset = libraryFor(config, which);
    if (list.length >= MATERIAL_SLOTS - 1) { const taker = list.find(m => !m.worldGround && !m.worldWater); list = list.map(m => m === taker ? {...Object.fromEntries(Object.entries(m).filter(([k]) => !MAP_ROLES.some(([r]) => r === k))), [role]: true} : m); continue; }   // the taker gives up any other role
    const added = addMaterial(list, preset, preset.name); list = added.materials.map(m => m.slot === added.slot ? {...m, [role]: true} : m);
  }
  return list;
}
// The world's surface layers that draw a material (config.surface, a layer with `material`, a library key): one copy of each library
// material they draw, its key as the copy's worldLayer, shared by every layer that draws it (the three snows draw one snow), added
// while the list has room.
function withLayerCopies(list, config) {
  for (const key of new Set((config.surface || []).map(l => l?.material).filter(k => k != null))) {
    const m = LIBRARY[key];
    if (m && !list.some(o => o.worldLayer === key) && list.length < MATERIAL_SLOTS - 1) { const added = addMaterial(list, m, m.name); list = added.materials.map(o => o.slot === added.slot ? {...o, worldLayer: key} : o); }
  }
  return list;
}
// Whether a layer that draws a library material has no copy in the list (one that became the world's ground or water: assignMaterial).
export const layerCopyMissing = (surface, list) => (surface || []).some(l => l?.material != null && LIBRARY[l.material] && !(list || []).some(m => m.worldLayer === l.material));
export function withWorldMaterials(value, config, {carried = false} = {}) {
  let list = withGroundAndWater(copyMaterials(value) ?? [], config);
  // The world's other roles (MAP_ROLES: config.materials.high, .rock, .slope, .debris, .beach, .fringe, .body, .crystal), each a library material
  // added while the list has room. Level raised ground takes the highland material; every rock face shows the rock material's grain, grit and
  // shine under its rock type's color (a rock type may name another, struct Rock material); the slope cover, the debris fragments, the beach
  // sand and a world's mineral margins read theirs. A map without one draws that surface from another (engine-frag.wgsl roleColor).
  // A list that already holds one of the world's surface roles (a map made with them, reopened in its world) keeps the ones its artist
  // cleared or deleted; a new map, a scene, a list saved before them and a map carried from another world (`carried`: its clears were made
  // for that world's surfaces) take every one the world names. The highland and crystal materials join any list with room (the crystals'
  // color is their material's: a map without one draws them in the rock material's), and so does a beach another world lends
  // (sculpt-scene.js borrowBeach sets config.beachTable): it is chosen on purpose, after the map was made.
  const surfaced = !carried && list.some(o => MAP_ROLES.slice(1).some(([r]) => o[r]));
  for (const [role, key] of MAP_ROLES) {
    const m = LIBRARY[config.materials?.[key]];
    if (m && (role === 'worldHigh' || role === 'worldCrystal' || (role === 'worldBeach' && config.beachTable) || !surfaced) && !list.some(o => o[role]) && list.length < MATERIAL_SLOTS - 1) { const added = addMaterial(list, m, m.name); list = added.materials.map(o => o.slot === added.slot ? {...o, [role]: true} : o); }
  }
  list = withLayerCopies(list, config);   // each surface layer's material
  // A world may name more materials its tools lay down (config.materials.extra: library keys; a tool's `material`, sculpt-tools.js
  // toolMaterialSlot). Each the list lacks is added while it has room.
  for (const key of config.materials?.extra || []) {
    const m = LIBRARY[key];
    if (m && !list.some(o => o.source === key) && list.length < MATERIAL_SLOTS - 1) list = addMaterial(list, m, m.name).materials;
  }
  // In copyMaterials' key order, as the list it started from: a role added above goes last in its material, and a caller that compares
  // lists as text (sculpt.js setSurfaceList) would see a change where there is none.
  return copyMaterials(list);
}
// The world's ground and its water, like its sliders, are the map's world settings (kept with the map since 2026-11-19); its other
// materials are its own too. A map's list (a save's, or none for a new map) takes the world's two here, each in the slot the map already
// gave that role. `config.worldMaterials` holds the map's saved ones (keptWorldMaterials); the rest are the library's.
export function adoptWorldMaterials(value, config, {carried = false} = {}) {
  let list = withWorldMaterials(value, config, {carried});
  for (const [role, which] of ROLES) {
    const source = config.worldMaterials?.find(m => m[role]) ?? libraryFor(config, which), at = list.find(m => m[role]);
    const name = uniqueName(list.filter(m => m !== at), nameOf(source.name));
    list = list.map(m => m === at ? {...m, name, ...copyMaterial(source)} : m);
  }
  // The world's other surfaces are world settings too (the owner's decision of 2026-11-16): its role materials and the materials its surface
  // layers draw. A copy the world keeps (config.worldMaterials) replaces the map's; otherwise a role still holding a library material
  // unedited (another world's, as a map carried into this one has) takes this world's library material.
  for (const at of list.filter(m => worldKey(m) && !m.worldGround && !m.worldWater)) {
    const key = worldKey(at), kept = config.worldMaterials?.find(m => worldKey(m) === key);
    if (kept) { const name = uniqueName(list.filter(m => m !== at), nameOf(kept.name)); list = list.map(m => m === at ? {...m, name, ...copyMaterial(kept)} : m); continue; }
    const role = MAP_ROLES.find(([r]) => at[r]); if (!role) continue;
    const want = LIBRARY[config.materials?.[role[1]]], unedited = LIBRARY[at.source] && JSON.stringify(copyMaterial(at)) === JSON.stringify(copyMaterial(LIBRARY[at.source]));
    // A carried map's surface this world does not name (Desert's highland in Green): another world's, so it stops being one of this world's.
    // It stays in the list as the map's own (slots are positions), and the map's world matches this one's (a refresh opens it in place).
    if (!want) { if (carried && unedited) list = list.map(m => m === at ? Object.fromEntries(Object.entries(m).filter(([k]) => k !== role[0])) : m); continue; }
    if (at.source === config.materials[role[1]] || !unedited) continue;
    const name = uniqueName(list.filter(m => m !== at), want.name);
    list = list.map(m => m === at ? {...m, name, ...copyMaterial(want)} : m);
  }
  return list;
}
// What makes a material the world's: its role (ground, water, or one of MAP_ROLES) or the surface layer it draws ('layer:' and its key);
// null for a map's own.
export const worldKey = m => m?.worldGround ? 'worldGround' : m?.worldWater ? 'worldWater' : MAP_ROLES.find(([r]) => m?.[r] === true)?.[0] ?? (m?.worldLayer ? 'layer:' + m.worldLayer : null);
// The library material this look of the world names for that key: ground and water always have one; a role or a layer may have none.
function worldLibraryKey(config, key) {
  if (key === 'worldGround' || key === 'worldWater') return libraryKey(config, key === 'worldGround' ? 'ground' : 'water');
  const role = MAP_ROLES.find(([r]) => r === key);
  if (role) return LIBRARY[config.materials?.[role[1]]] ? config.materials[role[1]] : null;
  const material = key.slice(6);   // 'layer:' and the library material the world's layers draw
  return LIBRARY[material] && (config.surface || []).some(l => l?.material === material) ? material : null;
}
// What the world keeps of a map's list: each of its world materials (worldKey: ground, water, a role, a layer's) where it differs from the
// library material that look names, marked with that library material (`replaces`; null where the look names none). A world nobody
// changed keeps nothing, so a later revision of the library reaches it; and an edit follows the library material it replaces.
const libraryKey = (config, which) => LIBRARY[config.materials?.[which]] ? config.materials[which] : `green-${which}`;
const keyFields = key => key.startsWith('layer:') ? {worldLayer: key.slice(6)} : {[key]: true};
export function worldOwnMaterials(list, config) {
  return (list ?? []).filter(m => worldKey(m)).flatMap(m => {
    const key = worldKey(m), replaces = worldLibraryKey(config, key), preset = replaces ? LIBRARY[replaces] : null;
    // A renamed ground or water counts as changed; the others are named for their layer or made unique in the list, so their graph decides.
    const named = key === 'worldGround' || key === 'worldWater' ? m.name === preset?.name : true;
    if (preset && named && JSON.stringify(copyMaterial(m)) === JSON.stringify(copyMaterial(preset))) return [];
    return [{replaces, name: m.name, ...keyFields(key), ...copyMaterial(m)}];
  });
}
// The kept materials that apply to this look of the world: for each world key, the one that replaces the library material the look names.
// One with no mark (a world file's, or an earlier store's) applies to any look. Damaged entries are dropped.
export function keptWorldMaterials(stored, config) {
  const kept = [], seen = new Set();
  for (const m of Array.isArray(stored) ? stored : []) {
    const key = object(m) ? worldKey(m) : null; if (!key || seen.has(key)) continue;
    const replaces = worldLibraryKey(config, key);
    if (m.replaces !== undefined && m.replaces !== replaces) continue;
    try { kept.push({replaces, name: nameOf(m.name), ...keyFields(key), ...copyMaterial(m)}); seen.add(key); } catch (_) {}
  }
  return kept;
}
// The materials a map hands its world (a save's world settings, a world file): every one with a world key.
export const worldKept = list => (list ?? []).filter(m => worldKey(m));
// A new map's materials: the world's two.
export const worldMaterials = config => adoptWorldMaterials(null, config);
export const duplicateMaterial = (list, slot) => { const m = find(list, slot); return addMaterial(list, m, `${m.name} copy`); };
const find = (list, slot) => { const m = list.find(m => m.slot === slot); if (!m) throw Error(`No material in slot ${slot}.`); return m; };
export const renameMaterial = (list, slot, name) => { find(list, slot); return list.map(m => m.slot === slot ? {...m, name: nameOf(name)} : m); };
export const setMaterial = (list, slot, material) => { find(list, slot); const copy = copyMaterial(material); return list.map(m => m.slot === slot ? {...m, ...copy} : m); };
const withoutMapRoles = o => Object.fromEntries(Object.entries(o).filter(([k]) => !MAP_ROLES.some(([r]) => r === k)));
export function assignMaterial(list, slot, role) {
  const m = find(list, slot);
  const mapRole = MAP_ROLES.find(([r]) => r === role);
  if (mapRole) {
    // A material holds one of these roles at most, so choosing another moves it there: the surface it drew falls back (engine-frag.wgsl
    // roleColor), as when its role is cleared. The ground, the water and a layer's copy draw nothing else.
    const held = roleOf(m), switching = MAP_ROLES.some(([r]) => r === held);
    if (held && held !== role && !switching) throw Error(`This material is the world’s ${roleName(held)}. Duplicate it to use it as ${mapRole[2]} too.`);
    return list.map(({[role]: _, ...o}) => o.slot === slot ? {...withoutMapRoles(o), [role]: true} : o);
  }
  const other = role === 'worldGround' ? 'worldWater' : 'worldGround';
  if (m[other]) throw Error(role === 'worldGround' ? 'This material is the world’s water. Duplicate it to use it as ground too.' : 'This material is the world’s ground. Duplicate it to use it as water too.');
  // A material that becomes the ground or water stops being the highland ground or the rock, and stops drawing a surface layer (which takes
  // a fresh copy of its library material: the editor's editMaterials, layerCopyMissing), so a full list refuses a layer's copy.
  if (m.worldLayer && LIBRARY[m.worldLayer] && list.length >= MATERIAL_SLOTS - 1) throw Error(`This material draws surface layers, which would need a fresh copy of ${LIBRARY[m.worldLayer].name}, and the map already has ${MATERIAL_SLOTS - 1} materials. Remove a material first.`);
  return list.map(o => { const kept = o.slot === slot ? Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'worldLayer' && !MAP_ROLES.some(([r]) => r === k))) : o; return {...kept, [role]: o.slot === slot}; });
}
// A stroke's material: -1 for the ground beneath, 0 for the world's ground, else a slot the map still has.
export function strokeMaterial(node, list) {
  const slot = node?.params?.groundPreset;
  return Number.isInteger(slot) && (slot === 0 || list.some(m => m.slot === slot && !m.worldWater)) ? slot : -1;
}
// A stroke's material as copied shapes remember it (sculpt.js copyShapes): its key and name, not its slot, which a deleted material frees for
// the next one added. materialSlotFor finds it again at paste time: the material with its key, else its name; the ground beneath (-1) when the
// map no longer has it, or `ref` is null.
export const materialRef = (list, slot) => { const m = list.find(o => o.slot === slot); return m ? {key: m.key ?? null, name: m.name} : null; };
export function materialSlotFor(list, ref) {
  const usable = list.filter(m => !m.worldWater), m = ref && ((ref.key && usable.find(o => o.key === ref.key)) || usable.find(o => o.name === ref.name));
  return m ? m.slot : -1;
}
export const keepStrokeMaterials = (nodes, list) => nodes.map(n => n.params && n.params.groundPreset !== undefined && n.params.groundPreset !== strokeMaterial(n, list) ? {...n, params: {...n.params, groundPreset: strokeMaterial(n, list)}} : n);
// The materials the renderer caches: the world's surfaces, every rock type's and the strokes'. The set changes only with a material, a rock
// type or a painted stroke, never with a stroke's shape settings, so the cache is not rebuilt inside a draw (the digest guard).
export function materialsInUse(nodes, list, rocks = []) {
  const used = new Set([...list.filter(m => roleOf(m)).map(m => m.slot), ...(rocks ?? []).map(r => r.material).filter(s => s > 0), ...nodes.filter(n => !n.hidden && (n.kind === 'landform' || n.kind === 'paint' && (n.params?.paintChannel === 26 || n.params?.paintChannel === undefined))).map(n => strokeMaterial(n, list))]);
  return list.filter(m => used.has(m.slot));
}
// The map's materials as a world's surface list draws them (docs/SURFACE_LAYERS.md; layers bind copies by layerKey). A copy whose layer no
// longer draws it (removed, cleared to its own color, set to another library material, or a list of another world or map) gives up its
// binding and leaves the list unless a stroke (hidden ones too) or a rock type uses it; then each layer that draws a material and lacks a
// copy gets one. Pure: the editor calls it on each surface edit and on loading a map, with that map's strokes. It adds the layers' copies
// alone (and a ground and water where a list has none): the world's other roles and extra materials join a map when it loads
// (withWorldMaterials), so one the artist cleared or deleted stays gone through later surface edits.
export function surfaceMaterials(surface, materials, {config, nodes = [], rocks = []}) {
  const drawn = new Set((surface || []).map(l => l?.material).filter(k => k != null)), loose = new Set();
  let next = (materials || []).map(m => {
    if (!m.worldLayer || drawn.has(m.worldLayer)) return m;
    loose.add(m.slot); const {worldLayer, ...rest} = m; return rest;
  });
  if (loose.size) { const used = new Set(materialsInUse(nodes.map(n => n.hidden ? {...n, hidden: false} : n), next, rocks).map(m => m.slot)); next = next.filter(m => !loose.has(m.slot) || used.has(m.slot)); }
  return copyMaterials(withLayerCopies(withGroundAndWater(copyMaterials(next) ?? [], config), {...config, surface}));
}
export function deleteMaterial(list, nodes, slot, rocks = []) {
  const m = find(list, slot);
  if (m.worldLayer) throw Error('This material draws surface layers. In World › Surface, choose another material for them or remove them first.');
  const rock = (rocks ?? []).find(r => r.material === slot);
  if (rock) throw Error(`This is the surface of the rock type ${rock.name}. Choose another material for it first.`);
  if (m.worldGround || m.worldWater) throw Error(`This is the world’s ${m.worldGround ? 'ground' : 'water'}. Assign another material first.`);
  // Deleting the highland material leaves the map without one: raised ground draws the ground. Deleting the rock material leaves rock its
  // flat color, with no grain or grit.
  const next = list.filter(o => o.slot !== slot); return {materials: next, nodes: keepStrokeMaterials(nodes, next)};
}
// Where a material is used: as the world's ground or water, and by how many visible strokes.
export const materialUsers = (nodes, list, slot, rocks = []) => { const m = find(list, slot); return {rocks: (rocks ?? []).filter(r => r.material === slot).map(r => r.name), world: roleOf(m) ? roleName(roleOf(m)) : '', strokes: nodes.filter(n => !n.hidden && n.params?.groundPreset === slot).length}; };
export const materialText = m => JSON.stringify({format: 'terraform-material', name: m.name, ...copyMaterial(m)});
export function parseMaterialText(value) {
  let m; try { m = JSON.parse(value); } catch { throw Error('The clipboard has no material.'); }
  if (m?.format !== 'terraform-material') throw Error('The clipboard has no material.');
  return {name: nameOf(m.name), ...copyMaterial(m)};
}
// What the cache holds: 16 bytes a texel a layer (a material, or a Worn or Deposit color it draws: color and shine in half floats, height in a
// full float, the palette reduction in bytes), and while any material in use has a
// staged node (stagePlan) the stage textures, MAX_STAGES layers and two scratch layers of rgba32float.
export function materialCacheUsage(count, pool = MATERIAL_REPEAT, staged = false) {
  if (!Number.isInteger(count) || count < 0 || count > MATERIAL_SLOTS * (1 + MATERIAL_STATES.length)) throw Error('Invalid material cache size.');
  const stageBytes = staged ? (MAX_STAGES + 2) * 16 * pool * pool : 0, bytes = count * 16 * pool * pool + stageBytes;
  return {bytes, stageBytes, budget: MATERIAL_CACHE_BYTES, fits: bytes <= MATERIAL_CACHE_BYTES};
}
