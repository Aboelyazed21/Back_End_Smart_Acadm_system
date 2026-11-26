# syntax=docker/dockerfile:1
# Railway build context: this folder's root (needs backend-api/, db/ and regulation-data/).
# Local development still uses backend-api/Dockerfile from the main repository.
FROM node:20-alpine AS deps
WORKDIR /app/backend
COPY backend-api/package.json backend-api/package-lock.json ./
RUN npm ci

FROM deps AS build
COPY backend-api/tsconfig.json ./
COPY backend-api/src ./src
RUN npm run build

FROM node:20-alpine AS runtime
# Railway injects PORT; NODE_ENV is pinned to production so demo data and
# development defaults can never leak into a deployed environment.
ENV NODE_ENV=production \
    REGULATION_DATA_DIR=/app/regulation-data
WORKDIR /app/backend
COPY backend-api/package.json backend-api/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/backend/dist ./dist
COPY backend-api/assets ./assets
COPY db /app/db
COPY regulation-data /app/regulation-data
COPY backend-api/docker-entrypoint.sh ./docker-entrypoint.sh
RUN chmod +x ./docker-entrypoint.sh
EXPOSE 4000
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["./docker-entrypoint.sh"]
