FROM node:22-bookworm-slim AS deps
WORKDIR /app
# Build tools are only needed when there is no ready-made better-sqlite3 for your processor
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/app/data DASHBOARD_HOST=0.0.0.0 MALLOC_ARENA_MAX=2
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN chmod +x deploy/docker-start.sh && mkdir -p /app/data && chown node:node /app/data
EXPOSE 3000
# starts as root only to give the data folder to the user "node", then runs the bot as that user
ENTRYPOINT ["/app/deploy/docker-start.sh"]
CMD ["node", "src/index.js"]
