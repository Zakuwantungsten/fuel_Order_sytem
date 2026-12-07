# ── Stage 1: Build ──────────────────────────────────────────
FROM node:20-alpine AS builder

WORKDIR /app

# Builder uses Alpine Chromium at runtime — skip Puppeteer's bundled Chrome download
ENV PUPPETEER_SKIP_DOWNLOAD=true

# Install deps first (layer cache optimized)
COPY package.json package-lock.json ./
RUN npm ci

# Copy source and compile TypeScript
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ── Stage 2: Production ────────────────────────────────────
FROM node:20-alpine

WORKDIR /app

# Create non-root user for security
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

# Chromium for PNG exports (Puppeteer). Alpine uses musl Chromium.
RUN apk add --no-cache \
    chromium \
    nss \
    freetype \
    harfbuzz \
    ca-certificates \
    ttf-freefont \
    font-noto \
  && rm -rf /var/cache/apk/*

ENV PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium-browser
ENV PUPPETEER_SKIP_DOWNLOAD=true
ENV CHROME_PATH=/usr/bin/chromium-browser

# Install production deps only
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy compiled output from builder
COPY --from=builder /app/dist ./dist

# Static assets directory (created empty; populate via volume or CI if needed)
RUN mkdir -p ./assets

# Own everything by non-root user
RUN chown -R appuser:appgroup /app

USER appuser

# Host platform injects PORT at runtime — default to 5000
EXPOSE 5000

# Health check (matches /api/health endpoint)
HEALTHCHECK --interval=30s --timeout=15s --start-period=60s --retries=5 \
  CMD wget -qO- http://localhost:${PORT:-5000}/api/health || exit 1

CMD ["node", "dist/entrypoint.js"]
