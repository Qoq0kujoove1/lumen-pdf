# Lumen PDF как сайт во внутренней сети: то же приложение без оболочки Windows. Документы обрабатываются
# в браузере сотрудника — сервер отдаёт только файлы программы и документов не видит.
#   docker build -t lumen-pdf .
#   docker run -d -p 8080:8080 --read-only --tmpfs /tmp --restart unless-stopped lumen-pdf
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY index.html vite.config.ts tsconfig.json ./
COPY scripts/copy-assets.mjs scripts/
COPY public public
COPY src src
RUN npm run build

# nginx без прав root, порт 8080
FROM nginxinc/nginx-unprivileged:stable-alpine
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
