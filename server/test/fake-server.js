// The real server with a simulated C388, for working on the remotes: `npm run fake`
const { Receiver } = require('../lib/receiver');
const { createApp } = require('../lib/http');
const { FakeC388 } = require('./fake-c388');

const port = Number(process.env.PORT) || 3999;
const c388 = new FakeC388();
const receiver = new Receiver({ createPort: () => c388.createPort() });
const app = createApp(receiver);

// Things that happen at the receiver itself.
app.post('/fake/set/:key/:value', (req, res) => { c388.change(req.params.key, req.params.value); res.sendStatus(200); });
app.post('/fake/unplug', (req, res) => { c388.unplug(); res.sendStatus(200); });
app.post('/fake/plug', (req, res) => { c388.present = true; res.sendStatus(200); });

app.listen(port, () => {
  console.log(`Simulated C388 on port ${port}`);
  receiver.start();
});
