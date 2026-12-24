FROM node:22-alpine AS build
WORKDIR /app

# The repository uses Bun's lockfile (bun.lock), not package-lock.json.
RUN npm install --global bun
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY . .
RUN bun run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production

# Install the runtime dependencies from package.json; no npm lockfile is committed.
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY --from=build /app/dist ./dist
COPY --from=build /app/server ./server
COPY --from=build /app/firebase-applet-config.json ./firebase-applet-config.json

EXPOSE 8080
CMD ["npm", "start"]
