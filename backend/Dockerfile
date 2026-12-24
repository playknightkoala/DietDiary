FROM node:22.24.0-alpine AS build
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22.24.0-alpine
# base image 釋出後 Alpine 才修補的系統套件（busybox、zlib、openssl…）在建置時補上，不必等官方 image 重包
RUN apk upgrade --no-cache
WORKDIR /app
ENV NODE_ENV=production
ENV DB_PATH=/app/data/diet.db
ENV UPLOAD_DIR=/app/uploads
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
EXPOSE 3001
CMD ["node", "dist/index.js"]
