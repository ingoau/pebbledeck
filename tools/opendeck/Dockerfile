# OpenDeck in a virtual X display, for testing the PebbleDeck plugin.
FROM debian:trixie-slim
ARG OPENDECK_VERSION=2.14.3
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl xvfb x11vnc xdotool imagemagick dbus-x11 procps python3 \
      fonts-liberation fonts-dejavu-core \
    && curl -fsSL -o /tmp/opendeck.deb \
      "https://github.com/nekename/OpenDeck/releases/download/v${OPENDECK_VERSION}/opendeck_${OPENDECK_VERSION}_amd64.deb" \
    && apt-get install -y --no-install-recommends /tmp/opendeck.deb \
    && rm -rf /tmp/opendeck.deb /var/lib/apt/lists/*
RUN useradd -m deck
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
USER deck
ENV DISPLAY=:99 WEBKIT_DISABLE_COMPOSITING_MODE=1 LIBGL_ALWAYS_SOFTWARE=1 NO_AT_BRIDGE=1
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
