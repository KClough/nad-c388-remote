const { EventEmitter } = require('node:events');

// A stand-in for the C388 and its serial adapter.
class FakeC388 {
  constructor() {
    this.main = {
      Model: 'C388', Volume: '-25.0', Mute: 'Off', Power: 'On', Sources: '8', Source: '1', SpeakerA: 'On', SpeakerB: 'Off',
    };
    this.names = ['TV', 'Optical 2', 'Coaxial 1', 'Coaxial 2', 'Vinyl', 'DAC', 'Line 2', 'Bluetooth'];
    this.enabled = [1, 2, 5, 8];
    this.present = true; // adapter plugged in
    this.silent = false; // replies do not arrive
    this.deaf = false; // commands are ignored
    this.received = [];
    this.opens = 0;
    this.port = null;
  }

  createPort() {
    const c388 = this;
    const port = new EventEmitter();
    port.isOpen = false;
    port.open = (done) => setImmediate(() => {
      if (!c388.present) return done(new Error('No such file or directory'));
      if (c388.port) return done(new Error('port is locked'));
      c388.opens += 1;
      c388.port = port;
      port.isOpen = true;
      done(null);
    });
    port.close = (done) => {
      port.isOpen = false;
      if (c388.port === port) c388.port = null;
      setTimeout(() => { port.emit('close'); done(null); }, 5);
    };
    port.write = (text) => text.split('\r').filter(Boolean).forEach((line) => c388.handle(line));
    return port;
  }

  unplug() {
    this.present = false;
    const { port } = this;
    this.port = null;
    port.isOpen = false;
    port.emit('close', new Error('device disconnected'));
  }

  say(line) {
    const { port } = this;
    if (this.silent) return;
    // Lines arrive in pieces.
    const text = `\r${line}\r`;
    setImmediate(() => {
      port?.emit('data', Buffer.from(text.slice(0, 4)));
      port?.emit('data', Buffer.from(text.slice(4)));
    });
  }

  change(key, value) {
    this.main[key] = value;
    this.say(`Main.${key}=${value}`);
  }

  handle(line) {
    this.received.push(line);
    if (this.deaf) return;
    if (line === 'Main?') return Object.entries(this.main).forEach(([k, v]) => this.say(`Main.${k}=${v}`));
    let m;
    if ((m = /^Source(\d+)\.(Name|Enabled)\?$/.exec(line))) {
      const id = Number(m[1]);
      return this.say(`${line.slice(0, -1)}=${m[2] === 'Name' ? this.names[id - 1] : this.enabled.includes(id) ? 'Yes' : 'No'}`);
    }
    if ((m = /^Main\.(\w+)\?$/.exec(line))) return this.say(`Main.${m[1]}=${this.main[m[1]]}`);
    if ((m = /^Main\.(\w+)=(.*)$/.exec(line))) return this.change(m[1], m[2]);
    if ((m = /^Main\.Volume([+-])$/.exec(line))) return this.change('Volume', (Number(this.main.Volume) + (m[1] === '+' ? 0.5 : -0.5)).toFixed(1));
    if (line === 'Main.Source+') return this.change('Source', String(this.enabled[(this.enabled.indexOf(Number(this.main.Source)) + 1) % this.enabled.length]));
  }
}

module.exports = { FakeC388 };
