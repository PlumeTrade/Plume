# Plume settlement keeper (B4). Build from the REPO ROOT:
#   docker build -f keeper/Dockerfile -t plume-keeper .
#   docker run -e KEEPER_PRIVATE_KEY=0x... -e RPC_URL=... -e CHAIN_ID=4663 \
#     -v plume-keeper-state:/app/keeper-state \
#     -e KEEPER_STATE_PATH=/app/keeper-state/state.json plume-keeper
#
# KEEPER_PRIVATE_KEY must be a THROWAWAY key holding gas dust only — it has no
# privileges (settle() is permissionless); never reuse a treasury key.
FROM node:22-alpine

WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --omit=optional

COPY script/lib ./script/lib
COPY keeper/settle-bot.ts ./keeper/settle-bot.ts
COPY deployments ./deployments

# state.json lives outside the image; mount a volume and point
# KEEPER_STATE_PATH at it so the block cursor survives restarts.
ENV NODE_ENV=production

CMD ["npx", "tsx", "keeper/settle-bot.ts"]
