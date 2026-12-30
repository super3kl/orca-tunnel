# Lean production image for the single-process Orca Tunnel relay server.
FROM node:22-alpine AS deps
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM node:22-alpine
RUN addgroup -S orca-tunnel && adduser -S -G orca-tunnel orca-tunnel
WORKDIR /app
COPY --from=deps /app/server/node_modules ./server/node_modules
COPY src/wire.mjs ./src/wire.mjs
COPY server/package.json server/relay-server.mjs ./server/
USER orca-tunnel
ENV ORCA_TUNNEL_BIND=0.0.0.0
ENV ORCA_TUNNEL_PORT=8787
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/health || exit 1
WORKDIR /app/server
CMD ["node", "relay-server.mjs"]
