FROM node:22-alpine

WORKDIR /app
COPY package.json ./
COPY src ./src
COPY model ./model
COPY assets ./assets

ENV PORT=7000
EXPOSE 7000

CMD ["node", "src/server.js"]
