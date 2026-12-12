FROM node:24-slim AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json prisma.config.ts ./
COPY prisma ./prisma
COPY src ./src

# Dummy URL satisfies prisma.config.ts env() evaluation during build-time client generation.
RUN DIRECT_URL="postgresql://dummy:dummy@localhost:5432/dummy" npx prisma generate \
  && npm run build

FROM node:24-slim AS runner

WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/package*.json ./
COPY --from=builder /app/prisma.config.ts ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/src/swagger ./src/swagger

EXPOSE 5000

CMD ["sh", "-c", "npx prisma migrate deploy && exec node dist/server.js"]
