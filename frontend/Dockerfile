FROM node:22.24.0-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM nginx:1.31.11-alpine
# base image 釋出後 Alpine 才修補的系統套件（busybox、zlib、openssl…）在建置時補上，不必等官方 image 重包
RUN apk upgrade --no-cache
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
