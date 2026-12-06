FROM ghcr.io/guptasiddhant/storyshelf:0.19.0
USER root
WORKDIR /suite
RUN npm install --ignore-scripts --no-audit --no-fund @playwright/test@1.63.0 axe-core@4.14.1
COPY --chmod=0644 playwright.config.cjs stories.spec.cjs serve.cjs ./
USER node
ENTRYPOINT []
HEALTHCHECK NONE
CMD ["node", "node_modules/@playwright/test/cli.js", "test"]
