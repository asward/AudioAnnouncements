FROM debian:bookworm-slim

# Headless VLC: core + base plugins (ALSA output, HTTP access, Lua http/telnet interfaces).
RUN apt-get update \
 && apt-get install -y --no-install-recommends vlc-bin vlc-plugin-base ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# VLC refuses to run as root.
RUN useradd --create-home --groups audio vlc
COPY entrypoint.sh /usr/local/bin/entrypoint.sh

USER vlc
EXPOSE 8081 4212
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
