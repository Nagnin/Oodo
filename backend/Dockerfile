FROM node:22-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY auth ./auth
COPY domain ./domain
COPY payments ./payments
COPY sms ./sms
COPY db ./db
COPY scripts ./scripts

EXPOSE 4173

CMD ["npm", "start"]
