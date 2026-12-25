FROM oven/bun:1.4.4-slim
WORKDIR /app
COPY . .
ARG FLAVOR=plain
RUN echo "$FLAVOR" > flavor
CMD ["sh", "-c", "VERSION=$(cat version) exec bun server.ts"]
