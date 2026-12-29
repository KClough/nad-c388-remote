# NAD C388 remote

An iPhone and iPad remote for the NAD C388 amplifier, made after NAD's own app left the App Store. A Raspberry Pi talks to the amplifier through its RS232 port, and the app talks to the Pi over your home network.

![The remote in normal use, and when the amplifier doesn't answer](docs/remote.jpg)

- Power, volume, source and speakers A and B, with the amplifier's real state shown live on every open remote.
- Only the inputs enabled on the amplifier, under the names set there.
- A volume limit, -10 dB unless you change it.
- MilkDrop visuals that follow the music through the phone's microphone. The sound isn't recorded or sent anywhere.

The story behind it is on [my blog](https://kclough.github.io/nad-c388-remote/).

**Only tested with a C388** (firmware V1.69), a Raspberry Pi 4 and an FTDI USB serial adapter. Other NAD models with similar serial commands may work, but nobody has tried.

## Security

The server has no password. Any device on your network can control the amplifier, and so can a web page opened on one of them. Use it on a home network you trust, and never make port 3000 reachable from the internet.

## What you need

- A Raspberry Pi, or another Linux computer, with Node.js 20 or newer
- A USB to RS232 adapter, and a cable to the amplifier's RS232 port
- For the app: a Mac with Xcode, Node.js 22 or newer, and an Apple account. With a free account the app has to be installed again every 7 days.

There is no ready-made app to download.

## 1. The server on the Pi

```bash
git clone https://github.com/KClough/nad-c388-remote.git
cd nad-c388-remote/server
npm ci
ls /dev/serial/by-id/
```

The last command shows your adapter's name. Try the server with it:

```bash
NAD_SERIAL_PORT=/dev/serial/by-id/YOUR-ADAPTER npm start
```

From another terminal on the Pi, `curl http://localhost:3000/state` should answer with `"connected":true` and the amplifier's state. If the port can't be opened, your user may have to be in the `dialout` group: `sudo usermod -aG dialout $USER`, then log in again.

To start it with the Pi, stop the test with Ctrl+C, put your user name, folder and adapter into `deploy/nad-controller.service`, then:

```bash
sudo cp deploy/nad-controller.service /etc/systemd/system/
sudo systemctl enable --now nad-controller
```

| Setting | Default | |
|---|---|---|
| `NAD_SERIAL_PORT` | `/dev/ttyUSB0` | the adapter |
| `NAD_MAX_VOLUME` | `-10` | the loudest level a remote may set, in dB. The amplifier's own knob isn't limited. |
| `PORT` | `3000` | where the remotes connect |

The API and what the server does when the amplifier stops answering are in [server/README.md](server/README.md).

## 2. The app

On the Mac:

```bash
git clone https://github.com/KClough/nad-c388-remote.git
cd nad-c388-remote
npm ci
cp .env.example .env
```

Set the Pi's address in `.env`. An IP address is the most reliable, if your router always gives the Pi the same one.

Create `ios/signing.local.xcconfig` with an app ID of your own and your Apple team ID:

```
PRODUCT_BUNDLE_IDENTIFIER = com.yourname.nad-remote
DEVELOPMENT_TEAM = ABCDE12345
```

Then build the app, open the project in Xcode, choose your phone and press Run:

```bash
npm run build && npx cap copy ios
open ios/App/App.xcodeproj
```

Run the build line again after every change to `.env` or `src/`.

## Working on it without an amplifier

The server can run with a simulated C388:

```bash
npm --prefix server ci
npm --prefix server run fake
```

In a second terminal, `VITE_NAD_HOST=http://localhost:3999 npm start` opens the remote in a browser. `npm --prefix server test` runs the tests.

## Credits

The visuals are drawn by [Butterchurn](https://github.com/jberg/butterchurn), with its preset pack. The app is built with [Capacitor](https://capacitorjs.com). Both are under the MIT license.

This project is not connected with NAD Electronics. MIT license, see [LICENSE](LICENSE).
