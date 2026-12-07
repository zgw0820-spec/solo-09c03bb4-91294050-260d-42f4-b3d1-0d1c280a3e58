# 单一镜像：证书生成、接收端+管理网页、样例终端、自测均用它（不同 command）。
# 零第三方 npm 依赖，无需 npm install。
FROM node:22-bookworm-slim

ENV NODE_ENV=production
WORKDIR /app

# certgen 服务通过 scripts/gen-certs.sh 调用 openssl 生成演示证书；
# node:slim 默认不带 openssl CLI，这里显式装上（运行时的 mTLS 仍由 Node 内置 TLS 完成）。
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*

COPY package.json ./
COPY scripts ./scripts
COPY server ./server
COPY terminal ./terminal
COPY test ./test

RUN chmod +x scripts/gen-certs.sh && mkdir -p /data

EXPOSE 8443 8080
CMD ["node", "server/src/server.js"]
