FROM node:24-bookworm-slim
WORKDIR /app
COPY --chown=node:node server.mjs store.mjs operations.mjs create-user.mjs \
  model-billing.mjs model-config.mjs model-providers.mjs generation.mjs \
  mail.mjs verify-code.mjs payments.mjs pricing.mjs ./
COPY --chown=node:node web ./web
RUN mkdir /data && chown node:node /data
USER node
ENV HOST=0.0.0.0 PORT=8000 DATA_DIR=/data DB_PATH=/data/account.sqlite
EXPOSE 8000
CMD ["node","server.mjs"]
