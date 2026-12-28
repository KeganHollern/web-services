# download deps
FROM node:24-alpine AS deps
WORKDIR /app
COPY web/package.json web/package-lock.json ./
RUN npm ci

# build source code
FROM node:24-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY web/. ./
RUN npm run build

# build the game, an app of its own (game/README.md)
FROM node:24-alpine AS game
WORKDIR /game
RUN npm install -g pnpm@10
COPY game/package.json game/pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY game/. ./
# The version comes from the files, so players only hear about an update when the game has changed.
RUN BUILD_ID=$(find . -type f -not -path './node_modules/*' -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -c1-12) \
    pnpm build --base=/armistice/

# build go server
FROM golang:1.26.12 AS gobuilder
WORKDIR /app
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/. ./
RUN CGO_ENABLED=0 go build -o main main.go

# setup runtime
FROM alpine:latest AS runtime
WORKDIR /app
COPY --from=builder /app/dist /app/dist
COPY --from=game /game/dist /app/dist/armistice
COPY --from=gobuilder /app/main /app/main
CMD [ "/app/main" ]
