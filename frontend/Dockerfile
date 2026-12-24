# nginx 版本只寫在這一處：下方 FROM 與建置期檢查共用
ARG NGINX_VERSION=1.31.11

FROM node:22.24.0-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM nginx:${NGINX_VERSION}-alpine
ARG NGINX_VERSION
# base image 釋出後 Alpine 才修補的系統套件（busybox、zlib、openssl…）在建置時補上，不必等官方 image 重包。
# 官方 image 的 nginx 來自 nginx.org 的套件庫（裝完即移除該來源），Alpine 自己的套件庫另有一份 nginx；
# 萬一哪天 Alpine 的版號追過來，apk upgrade 會把它換成 Alpine 編的版本——所以升級後驗版號，不符就讓建置失敗
RUN apk upgrade --no-cache && nginx -v 2>&1 | grep -qF "nginx/${NGINX_VERSION}"
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
