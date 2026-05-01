FROM node:20-alpine

# Install build dependencies for better-sqlite3
RUN apk add --no-cache python3 make g++ sqlite

WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies (npm install works without package-lock.json)
RUN npm install --omit=dev

# Copy app source
COPY . .

# Create required directories
RUN mkdir -p data public/uploads/thumbnails public/uploads/videos

# Expose port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:3000/ || exit 1

# Start
CMD ["node", "src/app.js"]
