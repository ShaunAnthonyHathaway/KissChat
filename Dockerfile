# Dependencies are plain JavaScript, so they are installed once on the build
# machine's own architecture and copied into every platform's image.
# The default is for Docker versions without BuildKit, which don't set it.
ARG BUILDPLATFORM=${BUILDPLATFORM:-linux/amd64}
FROM --platform=$BUILDPLATFORM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY --from=deps /app/node_modules ./node_modules
COPY server ./server
COPY public ./public

# RUN_AS is the user the server drops to after fixing volume ownership
# (99:100 is nobody:users, the Unraid default).
ENV NODE_ENV=production DATA_DIR=/data UPLOADS_DIR=/uploads PORT=5477 RUN_AS=99:100
VOLUME ["/data", "/uploads"]
EXPOSE 5477
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD wget -qO /dev/null http://127.0.0.1:5477/healthz || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "server/main.js"]
