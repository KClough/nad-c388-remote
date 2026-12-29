import { microphoneAllowed } from './microphone.js';

// The Pi's address, or several to try in turn, separated by commas. Set in .env (see .env.example).
const HOSTS = (import.meta.env.VITE_NAD_HOST || 'http://raspberrypi.local:3000').split(',');

const RETRY = 1500; // wait before the next connection attempt, in ms
const CONNECT_TIMEOUT = 6000;
const COMMAND_TIMEOUT = 12000;
const HOLD_DELAY = 400; // hold a volume button this long to repeat
const HOLD_REPEAT = 150;
const MESSAGE_TIME = 4000;

const $ = (id) => document.getElementById(id);
const remote = $('remote');

let host = 0;
let feed = null;
let connectTimer;
let link = 'connecting'; // connecting | ok | no-receiver | no-pi
let state = null;

// --- Live state from the Pi ---

function connect() {
  clearTimeout(connectTimer);
  feed?.close();
  feed = new EventSource(`${HOSTS[host]}/events`);
  connectTimer = setTimeout(lost, CONNECT_TIMEOUT);
  feed.onmessage = ({ data }) => {
    clearTimeout(connectTimer);
    state = JSON.parse(data);
    link = state.connected ? 'ok' : 'no-receiver';
    show();
  };
  feed.onerror = lost;
}

function lost() {
  clearTimeout(connectTimer);
  feed.close();
  release();
  host = (host + 1) % HOSTS.length;
  link = 'no-pi';
  show();
  if (!document.hidden) connectTimer = setTimeout(connect, RETRY);
}

// iOS cuts the connection while the app is in the background.
document.addEventListener('visibilitychange', () => {
  release();
  if (document.hidden) {
    clearTimeout(connectTimer);
    feed?.close();
  } else {
    link = 'connecting';
    show();
    connect();
  }
});

// --- Commands ---

async function send(path) {
  let problem;
  try {
    const response = await fetch(`${HOSTS[host]}/${path}`, {
      method: 'POST',
      signal: AbortSignal.timeout(COMMAND_TIMEOUT),
    });
    if (response.ok) return true;
    problem = (await response.json()).error;
  } catch {
    lost();
    return false;
  }
  say(problem);
  return false;
}

// For buttons that wait until the receiver has confirmed.
async function press(button, path) {
  if (button.getAttribute('aria-busy') === 'true') return;
  button.setAttribute('aria-busy', 'true');
  await send(path);
  button.removeAttribute('aria-busy');
}

$('power').onclick = () => press($('power'), state.power ? 'power-off' : 'power-on');
$('speakerA').onclick = () => press($('speakerA'), `speaker-a-${state.speakerA ? 'off' : 'on'}`);
$('speakerB').onclick = () => press($('speakerB'), `speaker-b-${state.speakerB ? 'off' : 'on'}`);

// --- Visuals: alone on the screen with the button, behind the remote while the receiver is on ---

// Loaded on first use, so the remote itself stays quick to open.
const loadVisuals = () => import('./visuals.js');
const lessMotion = matchMedia('(prefers-reduced-motion: reduce)');
let visuals = null; // once loaded
let listening = false; // the microphone is allowed

const backgroundWanted = () => link === 'ok' && state.power === true && !lessMotion.matches;

async function updateVisuals() {
  if (!listening && backgroundWanted()) listening = await microphoneAllowed();
  if (!visuals && listening && backgroundWanted()) visuals = await loadVisuals();
  visuals?.follow(piAddress());
  visuals?.setBackground(listening && backgroundWanted());
}

const piAddress = () => (link === 'ok' || link === 'no-receiver' ? HOSTS[host] : null);

$('openVisuals').onclick = async () => {
  try {
    visuals = await loadVisuals();
    visuals.follow(piAddress());
    await visuals.openVisuals();
    listening = true;
    updateVisuals();
  } catch (error) {
    console.error(error);
    say(
      error.code === 'DENIED'
        ? 'Visuals need the microphone. Allow it for NAD Control in Settings.'
        : 'The visuals could not start.',
    );
  }
};

// --- Volume: one step per tap, more while held ---

let holdTimer;

function release() {
  clearTimeout(holdTimer);
  holdTimer = null;
}

function volumeButton(button, path) {
  let touched = false;
  const step = async () => {
    if (!(await send(path))) release();
  };
  const repeat = () => {
    if (button.disabled) return release();
    step();
    holdTimer = setTimeout(repeat, HOLD_REPEAT);
  };
  button.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    touched = true;
    button.setPointerCapture(event.pointerId);
    release();
    step();
    holdTimer = setTimeout(repeat, HOLD_DELAY);
  });
  for (const end of ['pointerup', 'pointercancel', 'lostpointercapture']) button.addEventListener(end, release);
  // Keyboard and VoiceOver click without touching.
  button.addEventListener('click', () => {
    if (!touched) step();
    touched = false;
  });
}

volumeButton($('down'), 'decrement-volume');
volumeButton($('up'), 'increment-volume');
document.addEventListener('contextmenu', (event) => event.preventDefault());

// --- Screen ---

let messageTimer;

function say(text) {
  $('message').textContent = text;
  clearTimeout(messageTimer);
  messageTimer = setTimeout(show, MESSAGE_TIME);
}

const STATUS = { connecting: 'Connecting…', 'no-pi': 'Not connected', 'no-receiver': 'Not connected' };
const HELP = {
  'no-pi': 'Can’t reach the Raspberry Pi. Check that this phone is on your home Wi-Fi.',
  'no-receiver': 'The Pi is running, but the receiver doesn’t answer. Check its power and the serial cable.',
};

function show() {
  clearTimeout(messageTimer);
  const ready = link === 'ok';
  const on = ready && state.power === true;
  remote.dataset.link = link;
  remote.dataset.power = state?.power ? 'on' : 'off';
  $('model').textContent = state?.model ? `NAD ${state.model}` : 'NAD';
  $('status').textContent = STATUS[link] ?? (on ? 'On' : 'Standby');
  $('message').textContent = HELP[link] ?? '';

  $('power').disabled = !ready;
  $('power').setAttribute('aria-pressed', String(on));

  const volume = on ? state.volume : null;
  $('db').textContent = volume === null ? '–' : volume.toFixed(1).replace('-', '−');
  $('fill').style.transform = `scaleX(${volume === null ? 0 : Math.min(1, Math.max(0, (volume + 80) / (state.maxVolume + 80)))})`;
  $('down').disabled = $('up').disabled = !on;

  for (const speaker of ['speakerA', 'speakerB']) {
    $(speaker).disabled = !on;
    $(speaker).setAttribute('aria-pressed', String(Boolean(state?.[speaker])));
  }

  showSources(on);
  updateVisuals().catch(console.error);
}

// Buttons are kept while the list stays the same, so a waiting one keeps its state.
let shownSources = '';

function showSources(on) {
  const sources = state?.sources ?? [];
  const list = JSON.stringify(sources);
  if (list !== shownSources) {
    shownSources = list;
    $('sources').replaceChildren(
      ...sources.map(({ id, name }) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = name;
        button.dataset.id = id;
        button.onclick = () => press(button, `source/${id}`);
        return button;
      }),
    );
  }
  for (const button of $('sources').children) {
    button.disabled = !on;
    button.setAttribute('aria-pressed', String(Number(button.dataset.id) === state.source));
  }
}

show();
connect();
