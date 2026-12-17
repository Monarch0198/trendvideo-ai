FROM node:24-bookworm-slim
WORKDIR /app
COPY --chown=node:node probe.mjs /app/probe.mjs
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8080
CMD ["node", "/app/probe.mjs"]
