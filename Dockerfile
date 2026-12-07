# Native cfsolve runner: pins the solver revision that the JS contract was
# validated against. Cache mounts are omitted so classic `docker build` works.
FROM rust:1.98.0-trixie AS cfsolve-builder

RUN apt-get update && apt-get install -y --no-install-recommends \
      cmake clang libclang-dev pkg-config python3 \
    && rm -rf /var/lib/apt/lists/*
ENV CARGO_HTTP_TIMEOUT=30 CARGO_NET_RETRY=1
WORKDIR /build
COPY native/cfsolve-runner/ ./
RUN cargo build --release --locked -j 2 && \
    cargo test --release --locked -j 2 && \
    cargo metadata --locked --offline --format-version 1 \
      --filter-platform x86_64-unknown-linux-gnu > /tmp/cfsolve-metadata.json && \
    mkdir -p /out && cp target/release/cfsolve-source /out/ && \
    python3 package-assets.py /tmp/cfsolve-metadata.json /out

FROM node:22.23.4-trixie

# clark-browser (stealth Chromium) needs GLIBC >= 2.38, which trixie provides.
# System deps mirror clark-browser's own runtime image.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl unzip \
    tini \
    xvfb \
    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 \
    libdbus-1-3 libdrm2 libxkbcommon0 libatspi2.0-0 libxcomposite1 \
    libxdamage1 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 \
    libcairo2 libasound2 libx11-xcb1 libfontconfig1 libx11-6 \
    libxcb1 libxext6 libxshmfence1 \
    libglib2.0-0 libgtk-3-0 libpangocairo-1.0-0 libcairo-gobject2 \
    libgdk-pixbuf-2.0-0 libxss1 libxtst6 fonts-liberation \
    fonts-noto-color-emoji fonts-unifont fonts-freefont-ttf \
    && rm -rf /var/lib/apt/lists/*

# Clark's latest release still contains Chromium 148. Use the patched official
# Chrome for Testing build instead of keeping that unsupported browser engine.
ARG CHROME_VERSION=156.0.8078.47
ARG CHROME_SHA256=e6c94490f0b6b337225aeb2d2a5034858516b7017356980ba94f5176d8774a50
RUN curl -fsSL -o /tmp/chrome.zip \
      "https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/linux64/chrome-linux64.zip" && \
    echo "${CHROME_SHA256}  /tmp/chrome.zip" | sha256sum -c - && \
    mkdir -p /opt/google && unzip -q /tmp/chrome.zip -d /opt/google && \
    mv /opt/google/chrome-linux64 /opt/google/chrome && \
    /opt/google/chrome/chrome --version && rm /tmp/chrome.zip

ENV CHROME_BIN=/opt/google/chrome/chrome
ENV CHROME_PATH=/opt/google/chrome/chrome

WORKDIR /app

COPY --chown=node:node package*.json ./

RUN npm ci --omit=dev
COPY --chown=node:node . .

# Native source engine (binary + the pinned solver profile and its answer files).
COPY --from=cfsolve-builder /out/ /opt/cfsolve/

RUN chmod 755 /app/docker-entrypoint.sh

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:3000/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/app/docker-entrypoint.sh"]
