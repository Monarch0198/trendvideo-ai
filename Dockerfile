FROM node:24-bookworm-slim
WORKDIR /app
COPY public/ public/
COPY src/ src/
COPY migrations/*.sql migrations/
COPY tests/legacy-schema.sql tests/
COPY server/*.mjs server/
RUN chmod -R a+rX,go-w /app && mkdir -p /data && chown node:node /data
USER node
EXPOSE 8080
STOPSIGNAL SIGTERM
CMD ["node", "server/main.mjs"]
