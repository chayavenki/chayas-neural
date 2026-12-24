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

# Use the same committed Bun lockfile for runtime dependencies as well.
RUN npm install --global bun
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile

COPY --from=build /app/dist ./dist
COPY --from=build /app/server ./server
COPY --from=build /app/firebase-applet-config.json ./firebase-applet-config.json

EXPOSE 8080
CMD ["bun", "run", "start"]
