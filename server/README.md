# NAD controller server

Runs on the Raspberry Pi, talks to the NAD C388 over its RS232 port (USB adapter, 115200 baud) and offers it to the remotes on port 3000.

## For the remotes

`GET /state` returns the state. `GET /events` sends the same JSON as server-sent events, at once and after every change.

```json
{"connected":true,"model":"C388","power":true,"volume":-25,"maxVolume":-10,"source":1,
 "sources":[{"id":1,"name":"TV"},{"id":5,"name":"Vinyl"}],"speakerA":true,"speakerB":true}
```

- `sources` holds only the inputs enabled on the receiver, with the names set there.
- `connected` is false when the adapter is missing or the receiver does not answer. The other values are then the last known ones (`null` if never read).

`GET /visuals` sends `{"position": 4711}` in the same way: which preset the visuals show, the same on every remote. The remotes hold the presets, all in the same order. It moves on every 30 s while a remote is watching.

Commands are `POST` without a body:

| Path | |
|---|---|
| `/power-on`, `/power-off` | |
| `/volume/:dB`, `/increment-volume`, `/decrement-volume` | never above `maxVolume` |
| `/source/:id`, `/increment-source` | enabled inputs only |
| `/visuals/next`, `/visuals/previous` | on every remote |
| `/speaker-a-on`, `/speaker-a-off`, `/speaker-b-on`, `/speaker-b-off` | |

The answer is `200 OK` once the receiver has confirmed, otherwise `{"error": "..."}` with 400 (bad value), 409 (volume limit), 503 (not connected or busy) or 504 (not confirmed).

## Work on it

`npm test` runs against a simulated receiver. `npm run fake` starts the server with that receiver on port 3999, to try a remote without touching the real one.

To update the Pi, run `git pull` there, `npm ci` in this folder if `package-lock.json` changed, then `sudo systemctl restart nad-controller`. Logs: `journalctl -u nad-controller`.

## When the receiver goes silent

`connected` turns false after 10 to 20 s of silence, or as soon as a command ends without any reply at all (8 s for power, 3 s for the others).

The server opens the port again after about 30 s, resets the USB adapter after about a minute (`deploy/reset-adapter.sh`, see below), then repeats the reset about once an hour. It never stops trying, so it reconnects by itself as soon as the receiver answers.

If the log says the adapter was reset and `connected` stays false, unplug the receiver from the mains for a moment, then check the serial cable. The Pi cannot do that part.

### Allowing the adapter reset

The reset needs root, so it only works if the server's user may run the script with `sudo` and no password. Without that, the log says the reset failed and everything else goes on as usual. To allow only this script, run `sudo visudo -f /etc/sudoers.d/nad-controller` and add a line with your user name and folder:

```
pi ALL=(root) NOPASSWD: /home/pi/nad-c388-remote/server/deploy/reset-adapter.sh
```

Whoever can change that file can then become root, so make it and its folder belong to root if that matters on your Pi.
