const test = require('node:test');
const assert = require('node:assert/strict');
const { Receiver } = require('../lib/receiver');
const { createApp } = require('../lib/http');
const { FakeC388 } = require('./fake-c388');
const { Visuals } = require('../lib/visuals');

const quiet = { info() {}, error() {} };
const timings = {
  writeGap: 1, reopen: 20, heartbeat: 40, refresh: 5000, sources: 5000, retryQuery: 20, confirm: 100, confirmPower: 150, maxWait: 80,
};

async function until(check, what) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out: ${what}`);
}

async function setup(t, { connect = true, visuals, resetAdapter, ...slower } = {}) {
  const c388 = new FakeC388();
  c388.present = connect;
  const receiver = new Receiver({ createPort: () => c388.createPort(), resetAdapter, log: quiet, timings: { ...timings, ...slower } });
  const server = createApp(receiver, { log: quiet, visuals }).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    receiver.stop();
    server.closeAllConnections();
    server.close();
  });
  receiver.start();
  if (connect) await until(() => receiver.state().connected && receiver.state().sources.length === 4, 'first state');
  const post = (path) => fetch(`${base}${path}`, { method: 'POST' });
  return { c388, receiver, base, post };
}

test('reports the whole state, with enabled inputs only', async (t) => {
  const { base } = await setup(t);
  assert.deepEqual(await (await fetch(`${base}/state`)).json(), {
    connected: true, model: 'C388', power: true, volume: -25, maxVolume: -10, source: 1,
    sources: [{ id: 1, name: 'TV' }, { id: 2, name: 'Optical 2' }, { id: 5, name: 'Vinyl' }, { id: 8, name: 'Bluetooth' }],
    speakerA: true, speakerB: false,
  });
});

test('every command of the current phone app still works', async (t) => {
  const { c388, post } = await setup(t);
  const steps = [
    ['/power-off', 'Power', 'Off'], ['/power-on', 'Power', 'On'],
    ['/speaker-a-off', 'SpeakerA', 'Off'], ['/speaker-a-on', 'SpeakerA', 'On'],
    ['/speaker-b-on', 'SpeakerB', 'On'], ['/speaker-b-off', 'SpeakerB', 'Off'],
    ['/increment-source', 'Source', '2'], ['/increment-volume', 'Volume', '-24.5'],
    ['/decrement-volume', 'Volume', '-25.0'], ['/volume/-30', 'Volume', '-30.0'],
  ];
  for (const [path, key, value] of steps) {
    const response = await post(path);
    assert.equal(response.status, 200, path);
    assert.equal(await response.text(), 'OK', path);
    assert.equal(c388.main[key], value, path);
  }
});

test('live events carry changes made at the receiver itself', async (t) => {
  const { c388, base } = await setup(t);
  const response = await fetch(`${base}/events`);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const next = async () => JSON.parse((await reader.read()).value.replace(/^data: /, ''));
  assert.equal((await next()).volume, -25);
  c388.change('Volume', '-31.5');
  assert.equal((await next()).volume, -31.5);
  c388.say('Main.Speaker B=On');
  assert.equal((await next()).speakerB, true);
  await reader.cancel();
});

test('volume: capped, checked, and nothing else gets through', async (t) => {
  const { c388, post } = await setup(t);
  assert.equal((await post('/volume/5')).status, 200);
  assert.equal(c388.main.Volume, '-10.0');
  assert.equal((await post('/increment-volume')).status, 409);
  assert.equal(c388.main.Volume, '-10.0');
  c388.received.length = 0;
  assert.equal((await post('/volume/loud')).status, 400);
  assert.equal((await post('/volume/-20%0DMain.Power=Off')).status, 400);
  assert.ok(!c388.received.some((line) => line.includes('=')));
});

test('volume up looks at the real level first', async (t) => {
  const { c388, post } = await setup(t);
  c388.main.Volume = '-8.0'; // knob turned, and the message about it got lost
  assert.equal((await post('/increment-volume')).status, 409);
  assert.equal(c388.main.Volume, '-8.0');
});

test('quick presses all count, and a burst stops at the limit', async (t) => {
  const { c388, post } = await setup(t);
  const press = (path, times) => Promise.all(Array.from({ length: times }, () => post(path)));
  for (const response of await press('/increment-volume', 8)) assert.equal(response.status, 200);
  assert.equal(c388.main.Volume, '-21.0');
  for (const response of await press('/decrement-volume', 3)) assert.equal(response.status, 200);
  assert.equal(c388.main.Volume, '-22.5');
  c388.change('Volume', '-11.0');
  await press('/increment-volume', 6);
  assert.equal(c388.main.Volume, '-10.0');
  c388.change('Volume', '-8.0');
  await press('/decrement-volume', 1);
  assert.equal(c388.main.Volume, '-8.5');
});

test('picks a source directly, but only an enabled one', async (t) => {
  const { c388, post } = await setup(t);
  assert.equal((await post('/source/5')).status, 200);
  assert.equal(c388.main.Source, '5');
  for (const id of ['3', '99', 'x']) assert.equal((await post(`/source/${id}`)).status, 400, id);
  assert.equal(c388.main.Source, '5');
});

test('an unconfirmed command is an error, not a success', async (t) => {
  const { c388, post } = await setup(t, { heartbeat: 5000 });
  c388.deaf = true;
  assert.equal((await post('/power-off')).status, 504);
});

test('a command without any reply shows the receiver as not connected at once', async (t) => {
  const { c388, receiver, post } = await setup(t, { heartbeat: 5000 });
  c388.silent = true;
  const response = await post('/power-off');
  assert.equal(response.status, 504);
  assert.equal((await response.json()).error, 'The receiver does not answer');
  assert.equal(receiver.state().connected, false);
  c388.silent = false;
  c388.change('Volume', '-30.0');
  await until(() => receiver.state().connected && receiver.state().power === false, 'recovery with the real state');
});

test('a refused command alone does not count as not connected', async (t) => {
  const { c388, receiver, post } = await setup(t, { heartbeat: 5000 });
  c388.handle = (line) => line.startsWith('Main.Power') && c388.say('Main.Power=On');
  const response = await post('/power-off');
  assert.equal((await response.json()).error, 'The receiver did not confirm the command');
  assert.equal(receiver.state().connected, true);
});

test('presses that waited too long are dropped', async (t) => {
  const { c388, post } = await setup(t, { heartbeat: 5000 });
  c388.deaf = true;
  const slow = post('/speaker-a-off');
  const late = [post('/increment-volume'), post('/increment-volume')];
  await new Promise((resolve) => setTimeout(resolve, 90));
  c388.deaf = false;
  await slow;
  for (const response of await Promise.all(late)) assert.equal(response.status, 503);
  assert.equal(c388.main.Volume, '-25.0');
});

test('starts without the adapter and connects once it is there', async (t) => {
  const { c388, receiver, post } = await setup(t, { connect: false });
  assert.equal((await post('/power-on')).status, 503);
  c388.present = true;
  await until(() => receiver.state().connected, 'connection');
});

test('comes back after the adapter was unplugged', async (t) => {
  const { c388, receiver } = await setup(t);
  c388.unplug();
  assert.equal(receiver.state().connected, false);
  c388.main.Volume = '-40.0';
  c388.present = true;
  await until(() => receiver.state().connected && receiver.state().volume === -40, 'reconnection');
  assert.equal(c388.opens, 2);
});

test('opens the port again when replies stop but sending still works', async (t) => {
  const { c388, receiver } = await setup(t);
  c388.silent = true;
  await until(() => !receiver.state().connected, 'silence noticed');
  await until(() => c388.opens > 1, 'port opened again');
  c388.silent = false;
  await until(() => receiver.state().connected, 'recovery');
  const { opens } = c388;
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(c388.opens, opens, 'stays on one connection');
});

test('resets the adapter when a new connection does not help, but not again and again', async (t) => {
  let resets = 0;
  const { c388, receiver } = await setup(t, { resetAdapter: async () => { resets += 1; c388.silent = false; } });
  c388.silent = true;
  await until(() => resets === 1, 'adapter reset');
  assert.equal(c388.opens, 2, 'a new connection was tried first');
  await until(() => receiver.state().connected, 'recovery');
  c388.silent = true;
  await until(() => resets === 2, 'reset at the next failure');
});

test('keeps trying when the adapter reset fails, without repeating it at once', async (t) => {
  let resets = 0;
  const { c388, receiver } = await setup(t, { resetAdapter: async () => { resets += 1; throw new Error('no'); } });
  c388.silent = true;
  await until(() => c388.opens >= 5, 'more connections');
  assert.equal(resets, 1);
  c388.silent = false;
  await until(() => receiver.state().connected, 'recovery');
});

// The positions a remote is told, as they come in.
async function watch(base) {
  const abort = new AbortController();
  const response = await fetch(`${base}/visuals`, { signal: abort.signal });
  const told = [];
  (async () => {
    let text = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      const messages = text.split('\n\n');
      text = messages.pop();
      for (const message of messages) if (message.startsWith('data: ')) told.push(JSON.parse(message.slice(6)).position);
    }
  })().catch(() => {});
  await until(() => told.length > 0, 'first position');
  return { told, close: () => abort.abort() };
}

test('visuals: every remote is on the same preset, also one that joins later', async (t) => {
  const { base, post } = await setup(t, { visuals: new Visuals({ presetTime: 60000 }) });
  const one = await watch(base);
  const two = await watch(base);
  const start = one.told[0];
  await post('/visuals/next');
  await post('/visuals/next');
  await post('/visuals/previous');
  const expected = [start, start + 1, start + 2, start + 1];
  await until(() => one.told.length === 4 && two.told.length === 4, 'all steps');
  assert.deepEqual(one.told, expected);
  assert.deepEqual(two.told, expected);
  assert.deepEqual((await watch(base)).told, [start + 1]);
});

test('visuals: move on by themselves, but only while a remote is watching', async (t) => {
  const visuals = new Visuals({ presetTime: 40 });
  const { base } = await setup(t, { visuals });
  const start = visuals.position;
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(visuals.position, start);
  const remote = await watch(base);
  await until(() => remote.told.length >= 3, 'moves on');
  assert.deepEqual(remote.told.slice(0, 3), [start, start + 1, start + 2]);
  remote.close();
  await until(() => visuals.watching === 0, 'gone');
  const last = visuals.position;
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(visuals.position, last);
});

test('the remote feed stays free of visuals', async (t) => {
  const { base, post } = await setup(t);
  const response = await fetch(`${base}/events`);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  await reader.read();
  await post('/visuals/next');
  await post('/volume/-30');
  assert.equal(JSON.parse((await reader.read()).value.replace(/^data: /, '')).volume, -30);
});
