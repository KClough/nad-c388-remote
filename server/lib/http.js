const express = require('express');
const cors = require('cors');
const { Visuals } = require('./visuals');

const PING_INTERVAL = 15000;

function createApp(receiver, { log = console, visuals = new Visuals() } = {}) {
  const app = express();
  app.use(cors());

  app.get('/state', (req, res) => res.json(receiver.state()));

  // Server-sent events: the full state at once, then again after every change.
  const feed = (res, source) => {
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const push = (state) => res.write(`data: ${JSON.stringify(state)}\n\n`);
    const ping = setInterval(() => res.write(': ping\n\n'), PING_INTERVAL);
    source.on('change', push);
    res.on('close', () => {
      clearInterval(ping);
      source.off('change', push);
    });
    push(source.state());
  };

  app.get('/events', (req, res) => feed(res, receiver));

  // A feed of its own, so remotes without visuals never see it.
  app.get('/visuals', (req, res) => {
    visuals.join();
    res.on('close', () => visuals.leave());
    feed(res, visuals);
  });

  const command = (path, run) =>
    app.post(path, async (req, res) => {
      try {
        await run(req.params);
        res.sendStatus(200);
      } catch (err) {
        log.error(`${req.path}: ${err.message}`);
        res.status(err.status || 500).json({ error: err.message });
      }
    });

  command('/power-on', () => receiver.setPower(true));
  command('/power-off', () => receiver.setPower(false));
  command('/speaker-a-on', () => receiver.setSpeaker('A', true));
  command('/speaker-a-off', () => receiver.setSpeaker('A', false));
  command('/speaker-b-on', () => receiver.setSpeaker('B', true));
  command('/speaker-b-off', () => receiver.setSpeaker('B', false));
  command('/source/:id', ({ id }) => receiver.setSource(Number(id)));
  command('/increment-source', () => receiver.nextSource());
  command('/volume/:level', ({ level }) => receiver.setVolume(Number(level)));
  command('/increment-volume', () => receiver.volumeUp());
  command('/decrement-volume', () => receiver.volumeDown());
  command('/visuals/next', () => visuals.move(1));
  command('/visuals/previous', () => visuals.move(-1));

  return app;
}

module.exports = { createApp };
