FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY doom-watch ./doom-watch
RUN mkdir -p /app/data
EXPOSE 3000
CMD ["npm", "start"]
