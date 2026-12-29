const { EventEmitter } = require('node:events');

const PRESET_TIME = 30000;

// Which preset the visuals show, the same on every remote. Only a position: the remotes hold the
// presets and all put them in the same order. It moves on by itself while a remote is watching.
class Visuals extends EventEmitter {
  constructor({ presetTime = PRESET_TIME } = {}) {
    super();
    this.setMaxListeners(0);
    this.presetTime = presetTime;
    this.position = Math.floor(Math.random() * 10000);
    this.watching = 0;
    this.timer = null;
  }

  state() {
    return { position: this.position };
  }

  move(step) {
    this.position += step;
    this.wait();
    this.emit('change', this.state());
  }

  wait() {
    clearTimeout(this.timer);
    if (this.watching > 0) this.timer = setTimeout(() => this.move(1), this.presetTime);
  }

  join() {
    this.watching += 1;
    if (this.watching === 1) this.wait();
  }

  leave() {
    this.watching -= 1;
    if (this.watching === 0) clearTimeout(this.timer);
  }
}

module.exports = { Visuals };
