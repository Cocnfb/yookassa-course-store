FROM node:24-bookworm-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8936
WORKDIR /app/nfb-commerce
COPY nfb-commerce/package.json ./
COPY nfb-commerce/src ./src
COPY nfb-commerce/scripts ./scripts
COPY nfb-site/dist /app/nfb-site/dist
COPY nfb-site/members /app/lessons
COPY deliverables/nfb-learning-products-20261112/catalog.json /app/content/catalog.json
COPY deliverables/nfb-learning-products-20261112/output/cocnfb-learning-repository.zip /app/content/output/cocnfb-learning-repository.zip
ENV PUBLIC_DIR=/app/nfb-site/dist LESSONS_DIR=/app/lessons CONTENT_DIR=/app/content DATABASE_PATH=/app/data/commerce.sqlite
RUN mkdir -p /app/data && chown node:node /app/data
USER node
EXPOSE 8936
HEALTHCHECK --interval=30s --timeout=4s --start-period=10s CMD node -e "fetch('http://127.0.0.1:8936/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.mjs"]
