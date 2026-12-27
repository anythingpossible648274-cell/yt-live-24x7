FROM node:20-slim

RUN apt-get update && apt-get install -y ffmpeg && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .

RUN mkdir -p uploads && chmod -R 777 /app

ENV PORT=7860
EXPOSE 7860
CMD ["npm", "start"]
