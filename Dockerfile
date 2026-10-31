FROM node:24-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .
RUN npm run build

FROM node:24-alpine
WORKDIR /app
# Install only production server dependencies
COPY package*.json ./
RUN npm install --omit=dev
# Copy built frontend
COPY --from=build /app/dist ./dist
# Copy server
COPY server ./server
# Copy database.sql for schema reference
COPY database.sql ./database.sql
# NOTE: configuration is passed via environment variables (docker-compose
# "environment:") or a mounted .env file — NOT baked into the image. The old
# `COPY .env* ./` failed the build whenever no .env file existed.

# DATA-INTEGRITY RELEASE (persistence fix):
#   The old image declared `VOLUME ["/app/data.db"]` — a volume mounted on a
#   FILE path. When the file didn't exist in the image, Docker created a
#   DIRECTORY named data.db instead, and SQLite could not open it; depending
#   on the driver this either crashed the app or silently produced a
#   different database than the operator intended.
#
#   Persistence now lives in the /app/data DIRECTORY:
#     DB_PATH=/app/data/data.db  (set via ENV below)
#
#   v27.2 — FIRST-CREATION IS AN EXPLICIT ONE-TIME CHOICE:
#     ANISAW_ALLOW_NEW_DB is NO LONGER baked into the image or compose file
#     (a permanently-set value defeated the guard: a missing volume silently
#     minted a new empty database and "accounts/anime vanished").
#
#     • FIRST deployment (empty volume):
#         docker compose run --rm -e ANISAW_ALLOW_NEW_DB=1 anisaw-node
#       (or add the variable to compose environment for exactly ONE start).
#       The app then writes /app/data/.anisaw-db-initialized — a marker that
#       protects every later start.
#     • LATER starts: if data.db is missing but the marker exists, the server
#       REFUSES to start (exit 1) instead of creating an empty replacement —
#       no matter what environment variables are set.
VOLUME ["/app/data"]
ENV DB_PATH=/app/data/data.db
EXPOSE 8080
CMD ["node", "server/index.js"]
