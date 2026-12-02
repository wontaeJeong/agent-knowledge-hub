FROM oven/bun:1.4.5 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
RUN bun run build

FROM oven/bun:1.4.5-slim
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY scripts/serve-web.mjs ./scripts/serve-web.mjs
USER bun
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD ["bun", "-e", "if (!(await fetch('http://127.0.0.1:8080/')).ok) process.exit(1)"]
CMD ["bun", "scripts/serve-web.mjs", "--production", "--host", "0.0.0.0", "--port", "8080"]
