FROM node:22.23.5-bookworm-slim@sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee

LABEL org.opencontainers.image.title="Personal Agent egress proxy"
WORKDIR /app
COPY --chmod=0444 proxy.mjs .
USER 10004:10004
EXPOSE 3128
CMD ["node", "proxy.mjs"]
