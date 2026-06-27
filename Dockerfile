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
# Copy .env with your Turso credentials
COPY .env ./.env
EXPOSE 8080
CMD ["node", "--env-file=.env", "server/index.js"]
