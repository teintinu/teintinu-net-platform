FROM oven/bun:1.3.11-alpine
WORKDIR /app
COPY package.json ./package.json
COPY src ./src
RUN chmod -R a+rX /app
USER bun
EXPOSE 3000
CMD ["bun", "run", "src/server.ts"]
