const { EventEmitter } = require('node:events');

// Loudest level a remote may ask for, in dB. The receiver's own knob is not limited.
const DEFAULT_MAX_VOLUME = -10;
const MIN_VOLUME = -80;
const VOLUME_STEP = 0.5;

const DEFAULT_TIMINGS = {
  writeGap: 50, // pause between two lines sent to the receiver
  reopen: 3000, // wait before the port is opened again
  heartbeat: 10000, // how often the receiver is asked for a sign of life
  refresh: 60000, // how often the whole state is read again
  sources: 300000, // how often source names and enabled inputs are read again
  retryQuery: 300, // how often an unconfirmed command is checked
  confirm: 3000, // how long a command may take
  confirmPower: 8000, // the same for power, which is slower
  maxWait: 2000, // a command that waited longer than this in the queue is dropped
};

// Unanswered heartbeats before the port is closed and opened again.
const MISSED_BEFORE_REOPEN = 2;

// If the receiver stays silent on a freshly opened port, the adapter itself is reset: at the second
// time in a row (about a minute), then only every 100th (about an hour), as it may just be unplugged.
const SILENT_BEFORE_RESET = 2;
const SILENT_BETWEEN_RESETS = 100;

class ReceiverError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Keeps the serial connection to the receiver alive and knows the receiver's state.
 *
 * `createPort` returns a port that is not open yet (see the SerialPort class).
 * `resetAdapter` (optional) resets the USB adapter and returns a promise.
 * Emits `change` with the public state whenever that state changes.
 */
class Receiver extends EventEmitter {
  constructor({ createPort, resetAdapter = null, log = console, timings = {}, maxVolume = DEFAULT_MAX_VOLUME }) {
    super();
    this.setMaxListeners(0);
    this.createPort = createPort;
    this.resetAdapter = resetAdapter;
    this.log = log;
    this.timings = { ...DEFAULT_TIMINGS, ...timings };
    this.maxVolume = maxVolume;

    this.port = null;
    this.responding = false;
    this.stopped = true;
    this.values = new Map(); // "Main.Volume" -> "-25.0"
    this.waiters = new Set();
    this.outbox = [];
    this.sending = false;
    this.commands = Promise.resolve();
    this.missed = 0;
    this.heard = 0; // lines received so far
    this.silences = 0; // times in a row the port was given up without a reply
    this.lastState = JSON.stringify(this.state());
  }

  start() {
    this.stopped = false;
    this.open();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reopenTimer);
    this.dropPort('server is stopping');
  }

  // --- Connection ---

  open() {
    if (this.stopped) return;
    const port = this.createPort();
    let opened = false;
    let failed = false;
    const fail = (reason) => {
      // Events of a port that was already given up must not start a second connection.
      if (failed || (opened && this.port !== port)) return;
      failed = true;
      if (this.port === port) this.dropPort(reason);
      this.scheduleOpen(reason);
    };

    port.on('error', (err) => fail(err.message));
    port.on('close', (err) => fail(err ? err.message : 'port closed'));
    port.on('data', (data) => this.port === port && this.receive(data));
    port.open((err) => {
      if (err) return fail(err.message);
      if (this.stopped || failed) return port.close(() => {});
      opened = true;
      this.port = port;
      this.partial = '';
      this.missed = 0;
      this.startPolling();
    });
  }

  scheduleOpen(reason) {
    if (this.stopped) return;
    // The same problem is logged once until the receiver answers again.
    if (reason !== this.lastProblem) this.log.error(`serial port: ${reason}; trying again until it works`);
    this.lastProblem = reason;
    clearTimeout(this.reopenTimer);
    this.reopenTimer = setTimeout(() => this.open(), this.timings.reopen);
  }

  dropPort(reason) {
    const { port } = this;
    this.port = null;
    this.setResponding(false);
    clearInterval(this.heartbeatTimer);
    clearInterval(this.refreshTimer);
    clearInterval(this.sourcesTimer);
    this.outbox = [];
    for (const waiter of [...this.waiters]) waiter.fail(new ReceiverError(503, `Receiver connection lost: ${reason}`));
    if (port && port.isOpen) port.close(() => {});
  }

  startPolling() {
    this.refresh();
    this.refreshSources();
    this.heartbeatTimer = setInterval(() => this.heartbeat(), this.timings.heartbeat);
    this.refreshTimer = setInterval(() => this.refresh(), this.timings.refresh);
    this.sourcesTimer = setInterval(() => this.refreshSources(), this.timings.sources);
  }

  // Receiving can die silently while sending still works, so silence means: open the port again.
  heartbeat() {
    if (this.missed >= MISSED_BEFORE_REOPEN) return this.giveUpPort();
    if (this.missed > 0) this.setResponding(false);
    this.missed += 1;
    this.send('Main.Power?');
  }

  async giveUpPort() {
    const reason = 'receiver does not answer';
    this.silences += 1;
    this.dropPort(reason);
    if (this.resetAdapter && this.silences % SILENT_BETWEEN_RESETS === SILENT_BEFORE_RESET) {
      this.log.error('still no answer on a new connection; resetting the USB adapter');
      try {
        await this.resetAdapter();
        this.log.error('USB adapter reset; if the receiver stays silent, unplug the receiver itself for a moment');
      } catch (err) {
        this.log.error(`USB adapter reset failed: ${err.message}`);
      }
    }
    this.scheduleOpen(reason);
  }

  refresh() {
    this.send('Main?');
  }

  refreshSources() {
    const count = Number(this.values.get('Main.Sources')) || 8;
    for (let id = 1; id <= count; id++) {
      this.send(`Source${id}.Name?`);
      this.send(`Source${id}.Enabled?`);
    }
  }

  // --- Sending and receiving ---

  send(line) {
    if (!this.port) return;
    this.outbox.push(line);
    if (!this.sending) this.drain();
  }

  async drain() {
    this.sending = true;
    while (this.outbox.length && this.port) {
      this.port.write(`\r${this.outbox.shift()}\r`);
      await sleep(this.timings.writeGap);
    }
    this.sending = false;
  }

  receive(data) {
    const lines = (this.partial + data.toString('latin1')).split(/[\r\n]+/);
    this.partial = lines.pop().slice(-200);
    for (const line of lines) this.receiveLine(line);
  }

  receiveLine(line) {
    const match = /^(Main|Source\d+)\.([^=]+)=(.*)$/.exec(line.trim());
    if (!match) return;
    // The receiver writes both "Main.SpeakerB" and "Main.Speaker B".
    const key = `${match[1]}.${match[2].replace(/\s/g, '')}`;
    const value = match[3].trim();

    this.heard += 1;
    this.missed = 0;
    this.silences = 0;
    const cameBack = !this.responding;
    this.values.set(key, value);
    this.setResponding(true);
    for (const waiter of [...this.waiters]) waiter.see(key, value);
    if (cameBack) {
      this.lastProblem = null;
      this.log.info('receiver answers');
      this.refresh();
      this.refreshSources();
    }
    this.announce();
  }

  setResponding(responding) {
    if (this.responding === responding) return;
    this.responding = responding;
    this.announce();
  }

  waitFor(key, matches, timeout) {
    return new Promise((resolve, reject) => {
      const finish = (settle, result) => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
        settle(result);
      };
      const waiter = {
        see: (seenKey, value) => seenKey === key && matches(value) && finish(resolve, value),
        fail: (error) => finish(reject, error),
      };
      const timer = setTimeout(() => finish(resolve, undefined), timeout);
      this.waiters.add(waiter);
    });
  }

  // --- State ---

  state() {
    const read = (key) => this.values.get(key);
    const flag = (key, on) => (read(key) === undefined ? null : read(key) === on);
    const number = (key) => (read(key) === undefined || Number.isNaN(Number(read(key))) ? null : Number(read(key)));

    const sources = [];
    for (let id = 1; id <= (number('Main.Sources') || 8); id++) {
      if (read(`Source${id}.Enabled`) === 'Yes') sources.push({ id, name: read(`Source${id}.Name`) || `Source ${id}` });
    }

    return {
      connected: this.port !== null && this.responding,
      model: read('Main.Model') || null,
      power: flag('Main.Power', 'On'),
      volume: number('Main.Volume'),
      maxVolume: this.maxVolume,
      source: number('Main.Source'),
      sources,
      speakerA: flag('Main.SpeakerA', 'On'),
      speakerB: flag('Main.SpeakerB', 'On'),
    };
  }

  announce() {
    const state = this.state();
    const text = JSON.stringify(state);
    if (text === this.lastState) return;
    this.lastState = text;
    this.emit('change', state);
  }

  // --- Commands. Each resolves once the receiver has confirmed it. ---

  // One command at a time. Old button presses are dropped, so they cannot all arrive late.
  enqueue(run) {
    const queuedAt = Date.now();
    const result = this.commands.then(() => {
      if (!this.port) throw new ReceiverError(503, 'The receiver is not connected to the Pi');
      if (Date.now() - queuedAt > this.timings.maxWait) throw new ReceiverError(503, 'The receiver is busy');
      return run();
    });
    this.commands = result.catch(() => {});
    return result;
  }

  // Sends `line` (if any) and waits until the value of `key` matches. The receiver usually reports
  // a change by itself, so it is only asked when there is no command or no such report.
  async confirm(key, line, matches = () => true, timeout = this.timings.confirm) {
    const deadline = Date.now() + timeout;
    const heardBefore = this.heard;
    let next = line || `${key}?`;
    while (Date.now() < deadline) {
      this.send(next);
      next = `${key}?`;
      const value = await this.waitFor(key, matches, this.timings.retryQuery);
      if (value !== undefined) return value;
      if (!this.port) break;
    }
    // Not a word in all that time: tell the remotes now, not only after the next heartbeats.
    if (this.port && this.heard === heardBefore) {
      this.setResponding(false);
      throw new ReceiverError(504, 'The receiver does not answer');
    }
    throw new ReceiverError(504, 'The receiver did not confirm the command');
  }

  set(key, value, timeout) {
    return this.enqueue(() => this.confirm(key, `${key}=${value}`, (seen) => seen === value, timeout));
  }

  setPower(on) {
    return this.set('Main.Power', on ? 'On' : 'Off', this.timings.confirmPower);
  }

  setSpeaker(speaker, on) {
    return this.set(`Main.Speaker${speaker}`, on ? 'On' : 'Off');
  }

  setSource(id) {
    return this.enqueue(() => {
      if (!this.state().sources.some((source) => source.id === id)) {
        throw new ReceiverError(400, 'That source is not enabled on the receiver');
      }
      return this.confirm('Main.Source', `Main.Source=${id}`, (seen) => Number(seen) === id);
    });
  }

  nextSource() {
    return this.enqueue(async () => {
      if (this.state().sources.length === 1) return;
      // A late reply to an earlier question still has the old value, so only a different one counts.
      const current = await this.confirm('Main.Source');
      await this.confirm('Main.Source', 'Main.Source+', (seen) => seen !== current);
    });
  }

  setVolume(level) {
    return this.enqueue(() => {
      if (!Number.isFinite(level)) throw new ReceiverError(400, 'Volume must be a number of dB');
      const limited = Math.min(this.maxVolume, Math.max(MIN_VOLUME, Math.round(level * 2) / 2));
      return this.changeVolume(limited);
    });
  }

  // Quick presses are added up and sent as one change, because each change takes the receiver
  // about 0.2 s.
  stepVolume(change) {
    if (!this.batch) {
      const batch = { change: 0 };
      this.batch = batch;
      batch.done = this.enqueue(async () => {
        // Read first: somebody may just have turned the knob.
        const current = Number(await this.confirm('Main.Volume'));
        this.batch = null; // later presses start a new batch
        if (batch.change > 0 && current >= this.maxVolume) {
          throw new ReceiverError(409, `Volume is limited to ${this.maxVolume} dB`);
        }
        const target = Math.max(MIN_VOLUME, batch.change > 0 ? Math.min(this.maxVolume, current + batch.change) : current + batch.change);
        if (target !== current) await this.changeVolume(target);
      }).finally(() => {
        if (this.batch === batch) this.batch = null;
      });
    }
    this.batch.change += change;
    return this.batch.done;
  }

  volumeUp() {
    return this.stepVolume(VOLUME_STEP);
  }

  volumeDown() {
    return this.stepVolume(-VOLUME_STEP);
  }

  changeVolume(level) {
    return this.confirm('Main.Volume', `Main.Volume=${level.toFixed(1)}`, (seen) => Number(seen) === level);
  }
}

module.exports = { Receiver, ReceiverError };
