const { execFile } = require('node:child_process');
const { join } = require('node:path');
const { promisify } = require('node:util');
const { SerialPort } = require('serialport');
const { Receiver } = require('./lib/receiver');
const { createApp } = require('./lib/http');

const httpPort = Number(process.env.PORT) || 3000;
const path = process.env.NAD_SERIAL_PORT || '/dev/ttyUSB0';

// The loudest level a remote may ask for, in dB.
const maxVolume = Number(process.env.NAD_MAX_VOLUME || -10);
if (!Number.isFinite(maxVolume)) throw new Error('NAD_MAX_VOLUME must be a number of dB, such as -10');

const receiver = new Receiver({
  maxVolume,
  createPort: () => new SerialPort({ path, baudRate: 115200, autoOpen: false }),
  resetAdapter: () =>
    promisify(execFile)('sudo', ['-n', join(__dirname, 'deploy/reset-adapter.sh'), path], { timeout: 15000 }),
});

const server = createApp(receiver).listen(httpPort, () => {
  console.log(`Server is listening on port ${httpPort}, receiver on ${path}`);
  receiver.start();
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    receiver.stop();
    server.close();
    setTimeout(() => process.exit(0), 300);
  });
}
