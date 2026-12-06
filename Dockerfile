# API, worker, reconciler, MCP server and the QBO emulator share one image; the compose file picks the command.
# Scope: with the default IPA_LLM_BACKEND=replay the API parses and extracts only documents already in cache/replay
# (the demo set); a new upload is stored and lands in review as extraction_failed. Live extraction needs
# IPA_LLM_BACKEND=anthropic with ANTHROPIC_API_KEY (the claude CLI is not in the image) and OCR language data mounted
# at /app/data/tessdata (or network access for tesseract.js to fetch it).
FROM node:24-slim
RUN apt-get update && apt-get install -y --no-install-recommends poppler-utils && rm -rf /var/lib/apt/lists/*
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
COPY tsconfig.json tsconfig.base.json ./
COPY packages packages
COPY services services
COPY cache/replay cache/replay
# Parse cache and OCR data are written at run time.
RUN mkdir -p data/tessdata && chown -R node:node cache data
USER node
EXPOSE 4000
CMD ["npx", "tsx", "services/posting/src/bin/api.ts"]
