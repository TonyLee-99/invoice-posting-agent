# API, worker, reconciler, MCP server and the QBO emulator share one image; the compose file picks the command.
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production NPM_CONFIG_UPDATE_NOTIFIER=false
COPY package.json package-lock.json ./
COPY packages/domain/package.json packages/domain/
COPY packages/extract/package.json packages/extract/
COPY packages/llm/package.json packages/llm/
COPY packages/matching/package.json packages/matching/
COPY packages/qbo/package.json packages/qbo/
COPY services/posting/package.json services/posting/
COPY apps/review/package.json apps/review/
# tsx runs the TypeScript sources directly (no build step); the review UI is not part of this image.
RUN npm ci --include=dev --workspaces --include-workspace-root --ignore-scripts \
 && npm cache clean --force
COPY tsconfig.json ./
COPY packages packages
COPY services services
COPY cache/replay cache/replay
USER node
EXPOSE 4000
CMD ["npx", "tsx", "services/posting/src/bin/api.ts"]
