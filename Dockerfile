FROM node:22-alpine

RUN apk add --no-cache ffmpeg wget libva mesa-va-gallium \
    && if [ "$(uname -m)" = "x86_64" ]; then apk add --no-cache intel-media-driver libva-intel-driver; fi \
    && mkdir -p /app /tmp/transcode-cache \
    && chown -R node:node /app /tmp/transcode-cache

WORKDIR /app
COPY --chown=node:node package.json /app/package.json
COPY --chown=node:node src /app/src

USER node
EXPOSE 3001

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
    CMD wget -qO- http://127.0.0.1:3001/health >/dev/null 2>&1 || exit 1

CMD ["node", "/app/src/server.js"]
