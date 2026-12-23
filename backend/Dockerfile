FROM node:22-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY auth ./auth
COPY domain ./domain
COPY payments ./payments
COPY sms ./sms
COPY storage ./storage
COPY monitoring ./monitoring
COPY notifications ./notifications
COPY mail ./mail
COPY db ./db
COPY scripts ./scripts

ENV UPLOAD_DIR=/data/uploads
RUN mkdir -p /data/uploads
VOLUME ["/data/uploads"]

EXPOSE 4173

CMD ["npm", "start"]
