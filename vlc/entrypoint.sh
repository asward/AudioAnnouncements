#!/bin/sh
# Build cvlc arguments from the environment and run VLC headless.
set -eu

if [ -z "${VLC_PASSWORD:-}" ]; then
  echo "VLC_PASSWORD must be set (it protects the HTTP and telnet interfaces)" >&2
  exit 1
fi

ALSA_DEVICE="${ALSA_DEVICE:-default}"
VLC_AOUT="${VLC_AOUT:-alsa}"
VLC_NETWORK_CACHING="${VLC_NETWORK_CACHING:-500}"
VLC_HTTP_PORT="${VLC_HTTP_PORT:-8081}"
VLC_TELNET_PORT="${VLC_TELNET_PORT:-4212}"

set -- \
  --intf dummy \
  --extraintf http:telnet \
  --http-host 0.0.0.0 --http-port "$VLC_HTTP_PORT" --http-password "$VLC_PASSWORD" \
  --telnet-host 0.0.0.0 --telnet-port "$VLC_TELNET_PORT" --telnet-password "$VLC_PASSWORD" \
  --aout "$VLC_AOUT" \
  --no-video --no-dbus \
  --no-loop --no-repeat \
  --network-caching "$VLC_NETWORK_CACHING" \
  "$@"

if [ "$VLC_AOUT" = "alsa" ]; then
  set -- "$@" --alsa-audio-device "$ALSA_DEVICE"
fi

echo "starting VLC: aout=$VLC_AOUT device=$ALSA_DEVICE http=:$VLC_HTTP_PORT telnet=:$VLC_TELNET_PORT network-caching=${VLC_NETWORK_CACHING}ms"
exec cvlc "$@"
