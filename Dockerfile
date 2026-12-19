FROM node:22-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY . .

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=10000 \
    VENICE_WEB_TRANSPORT=auto

EXPOSE 10000
CMD ["node", "src/cloud.mjs"]
