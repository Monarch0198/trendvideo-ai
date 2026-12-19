FROM node:24-bookworm-slim
WORKDIR /app
# .dockerignore limits the context to the runtime and versioned SQL.
COPY . .
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && node server/media.mjs \
 && chmod -R a+rX,go-w /app && mkdir -p /data && chown node:node /data
USER node
EXPOSE 8080
STOPSIGNAL SIGTERM
CMD ["node", "postgres/main.mjs"]
