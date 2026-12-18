# syntax=docker/dockerfile:1
# Multi-stage build: heavy build tools stay in the build stages, and the final
# image contains only production dependencies, the source and the built dashboard.

# ---- Stage 1: build the React dashboard into static files -------------------
FROM node:22-alpine AS dashboard
WORKDIR /dashboard
# Copy lockfiles first so `npm ci` is cached until dependencies actually change.
COPY dashboard/package.json dashboard/package-lock.json ./
RUN npm ci
COPY dashboard/ ./
RUN npm run build

# ---- Stage 2: install production-only server dependencies -------------------
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ---- Stage 3: the runtime image -----------------------------------------------
FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    PORT=3000
WORKDIR /app

# Files are owned by root and only readable by the app user: a compromised
# process cannot rewrite its own code.
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY --from=dashboard /dashboard/dist ./dashboard/dist

# Never run as root inside the container. The official image ships a `node` user.
USER node

EXPOSE 3000

# Liveness probe for `docker run`/compose. Uses Node's built-in fetch, so the
# image needs no curl/wget.
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Exec form: node is PID 1 and receives SIGTERM directly, so graceful shutdown runs.
CMD ["node", "src/server.js"]
