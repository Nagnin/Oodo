FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --omit=dev

COPY --chown=node:node server.js ./
COPY --chown=node:node db ./db
COPY --chown=node:node scripts ./scripts

EXPOSE 4173

USER node

CMD ["node", "server.js"]
