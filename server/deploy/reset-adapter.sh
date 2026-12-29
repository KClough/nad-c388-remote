#!/bin/sh
# Takes the serial adapter off the USB bus and puts it back, like unplugging it. Needs root.
# Usage: reset-adapter.sh /dev/serial/by-id/...
set -e
tty=$(basename "$(readlink -e "$1")")
usb=$(readlink -e "/sys/class/tty/$tty/device/../..")
[ -w "$usb/authorized" ] || { echo "no USB device behind $1" >&2; exit 1; }
# Always put it back, also when interrupted.
trap 'echo 1 > "$usb/authorized"' EXIT
trap 'exit 1' INT TERM HUP
echo 0 > "$usb/authorized"
sleep 1
