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
# Copy .env (optional — only PORT / DB_PATH overrides go here in v14)
COPY .env ./.env
# data.db is created at runtime; mount a volume on it to persist data
# across container restarts. See docker-compose.yml for an example.
VOLUME ["/app/data.db"]
EXPOSE 8080
CMD ["node", "server/index.js"]
