// MilkDrop visuals (Butterchurn), moved by what the microphone hears.
import butterchurn from 'butterchurn';
import presetPack from 'butterchurn-presets';
import { openMicrophone, setScreen } from './microphone.js';

const PRESET_TIME = 30000; // the next preset comes by itself, in ms
const BLEND = 2.7; // seconds
const CONTROLS_TIME = 4000;
const MAX_PIXELS = 1.2e6; // some presets are heavy; more is hardly visible

const SAMPLES = 1024; // what Butterchurn takes per picture
const SPREAD = 64; // see hear()

// The microphone hears a quiet room: bring the music to an even level, slowly, so beats stay beats.
const LEVEL = 0.22;
const MAX_GAIN = 40;
const LOUDER = 0.3; // seconds to follow
const QUIETER = 4;

const $ = (id) => document.getElementById(id);
const canvas = $('canvas');
const presets = presetPack.getPresets();
const names = Object.keys(presets).sort();

let visualizer;
let microphone = null;
let opening = null;
let full = false;
let background = false;
let position = Math.floor(Math.random() * 10000); // see presetAt()
let frame;
let lastTime;
let presetSince;
let controlsTimer;

// --- Sound ---

const heard = new Float32Array(SAMPLES + SPREAD);
const left = new Uint8Array(SAMPLES);
const right = new Uint8Array(SAMPLES);
let level = 0;

function hear(seconds) {
  microphone.read(heard);
  let sum = 0;
  for (const sample of heard) sum += sample * sample;
  const now = Math.sqrt(sum / heard.length);
  level += (now - level) * (1 - Math.exp(-seconds / (now > level ? LOUDER : QUIETER)));
  const gain = 128 * Math.min(MAX_GAIN, LEVEL / Math.max(level, 1e-6));
  // One microphone, but presets that draw left against right need a difference: right is a bit later.
  for (let i = 0; i < SAMPLES; i++) {
    left[i] = toByte(heard[i] * gain);
    right[i] = toByte(heard[i + SPREAD] * gain);
  }
  return { timeByteArray: left, timeByteArrayL: left, timeByteArrayR: right };
}

const toByte = (value) => Math.min(255, Math.max(0, Math.round(128 + value)));

// --- Picture ---

// Every remote gets the same preset for a position. Each round through all presets has its own order.
function presetAt(place) {
  const round = Math.floor(place / names.length);
  const order = [...names];
  let seed = round;
  for (let i = order.length - 1; i > 0; i--) {
    // mulberry32: random, but the same everywhere for the same seed
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    const j = ((mixed ^ (mixed >>> 14)) >>> 0) % (i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order[place - round * names.length];
}

function size() {
  const { clientWidth, clientHeight } = canvas;
  const scale = Math.min(devicePixelRatio, Math.sqrt(MAX_PIXELS / (clientWidth * clientHeight)));
  const width = Math.round(clientWidth * scale);
  const height = Math.round(clientHeight * scale);
  if (visualizer && canvas.width === width && canvas.height === height) return;
  canvas.width = width;
  canvas.height = height;
  visualizer?.setRendererSize(width, height);
}

function showPreset(place, blend = BLEND) {
  position = place;
  if (!visualizer) return; // it starts with this one
  const name = presetAt(place);
  $('preset').textContent = name;
  visualizer.loadPreset(presets[name], blend);
  presetSince = performance.now();
}

function draw(time) {
  frame = requestAnimationFrame(draw);
  if (!shared && time - presetSince > PRESET_TIME) showPreset(position + 1);
  const seconds = Math.min(0.1, Math.max(0.001, (time - lastTime) / 1000));
  lastTime = time;
  visualizer.render({ audioLevels: hear(seconds), elapsedTime: seconds });
}

// --- The same preset on every remote: the Pi says which. Without it, this one goes on alone. ---

let pi = null; // its address while it can be reached
let feed = null;
let feedFrom = null;
let shared = false;

export function follow(address) {
  pi = address;
  updateFeed();
}

function updateFeed() {
  const from = wanted() ? pi : null;
  if (from === feedFrom) return;
  feedFrom = from;
  feed?.close();
  shared = false;
  if (!from) return;
  feed = new EventSource(`${from}/visuals`);
  feed.onmessage = ({ data }) => {
    shared = true;
    const { position: place } = JSON.parse(data);
    if (place !== position) showPreset(place);
  };
  feed.onerror = () => (shared = false); // it tries again by itself
}

async function step(by) {
  if (shared) {
    try {
      const path = by > 0 ? 'next' : 'previous';
      const { ok } = await fetch(`${pi}/visuals/${path}`, { method: 'POST', signal: AbortSignal.timeout(2000) });
      if (ok) return;
    } catch {
      // Then only here.
    }
  }
  showPreset(position + by);
}

// --- Behind the remote, alone on the screen, or off ---

const wanted = () => (full || background) && !document.hidden;

function update() {
  const place = full ? 'full' : background ? 'background' : 'off';
  if (document.body.dataset.visuals !== place) {
    document.body.dataset.visuals = place;
    $('visuals').hidden = !full;
    setScreen(place);
  }
  updateFeed();
  if (!wanted()) {
    cancelAnimationFrame(frame);
    microphone?.close();
    microphone = null;
    return Promise.resolve();
  }
  if (microphone) return Promise.resolve();
  opening ??= start().finally(() => (opening = null));
  return opening;
}

async function start() {
  const opened = await openMicrophone();
  if (!wanted()) return opened.close();
  microphone = opened;
  size();
  if (!visualizer) {
    visualizer = butterchurn.createVisualizer(null, canvas, {
      width: canvas.width,
      height: canvas.height,
      pixelRatio: 1,
    });
    showPreset(position, 0);
  }
  lastTime = performance.now();
  frame = requestAnimationFrame(draw);
}

export async function openVisuals() {
  full = true;
  showControls();
  try {
    await update();
  } catch (error) {
    full = background = false;
    update();
    throw error;
  }
}

// Only for when the microphone is already allowed.
export function setBackground(on) {
  if (on === background) return;
  background = on;
  update().catch((error) => {
    console.error(error);
    background = false;
    if (!full) update();
  });
}

function showControls() {
  $('visuals').dataset.controls = 'on';
  clearTimeout(controlsTimer);
  controlsTimer = setTimeout(hideControls, CONTROLS_TIME);
}

function hideControls() {
  clearTimeout(controlsTimer);
  $('visuals').dataset.controls = 'off';
}

$('visuals').onclick = ({ target }) => {
  if (target !== $('visuals')) return;
  if (target.dataset.controls === 'on') hideControls();
  else showControls();
};
$('visualsClose').onclick = () => {
  full = false;
  update();
};
for (const [id, by] of [['presetBack', -1], ['presetNext', 1]]) {
  $(id).onclick = () => {
    step(by);
    showControls();
  };
}

new ResizeObserver(() => visualizer && size()).observe(canvas);

document.addEventListener('visibilitychange', () => {
  update().catch((error) => {
    console.error(error);
    full = background = false;
    update();
  });
});
