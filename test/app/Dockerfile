FROM oven/bun:1.4.4-slim
WORKDIR /app
COPY server.ts .
ARG LABEL=one
ENV LABEL=$LABEL
CMD ["bun", "server.ts"]
