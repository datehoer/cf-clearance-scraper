FROM rust:1.98.0-trixie AS cfsolve-builder

RUN timeout 180s apt-get -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 update && \
    timeout 300s apt-get -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 install -y --no-install-recommends \
      cmake clang libclang-dev pkg-config python3 && rm -rf /var/lib/apt/lists/*
ENV CARGO_HTTP_TIMEOUT=30 CARGO_NET_RETRY=1
WORKDIR /build
COPY native/cfsolve-runner/ ./
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/build/target \
    timeout 1200s cargo build --release --locked -j 2 && \
    timeout 180s cargo test --release --locked -j 2 && \
    timeout 60s cargo metadata --locked --offline --format-version 1 --filter-platform x86_64-unknown-linux-gnu > /tmp/cfsolve-metadata.json && \
    mkdir -p /out && cp target/release/cfsolve-source /out/ && \
    python3 package-assets.py /tmp/cfsolve-metadata.json /out

FROM node:20-trixie

# Native dependencies for Camoufox Firefox and its Python launch configuration.
RUN timeout 180s apt-get -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 update && timeout 300s apt-get -o Acquire::http::Timeout=20 -o Acquire::https::Timeout=20 install -y --no-install-recommends \
    ca-certificates \
    curl \
    tini \
    xvfb \
    python3 python3-venv \
    libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 \
    libdbus-1-3 libdrm2 libxkbcommon0 libatspi2.0-0 libxcomposite1 \
    libxdamage1 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 \
    libcairo2 libasound2 libx11-xcb1 libfontconfig1 libx11-6 \
    libxcb1 libxext6 libxshmfence1 \
    libglib2.0-0 libgtk-3-0 libpangocairo-1.0-0 libcairo-gobject2 \
    libgdk-pixbuf-2.0-0 libxss1 libxtst6 fonts-liberation \
    libdbus-glib-1-2 libxt6 libpci3 libxrender1 libxcursor1 libxi6 libxcb-shm0 libegl1 libgl1 \
    fonts-noto-color-emoji fonts-unifont fonts-freefont-ttf \
    && rm -rf /var/lib/apt/lists/*

# Keep the browser and driver identical to the live replay candidate.
ENV CAMOUFOX_VERSION=156.0.1-beta.36 \
    CAMOUFOX_SHA256=72637885ee67c93466ad377831c647192f8f08fb5c6fd9279de1320b49dd2b53 \
    CAMOUFOX_PYTHON=/opt/camoufox/bin/python \
    CAMOUFOX_EXECUTABLE=/opt/camoufox-browser/camoufox-bin \
    NODE_OPTIONS=--max-old-space-size=384

COPY requirements-browser.txt /tmp/requirements-browser.txt
RUN python3 -m venv /opt/camoufox && \
    timeout 300s "$CAMOUFOX_PYTHON" -m pip install --no-cache-dir --timeout 30 --retries 1 \
      --only-binary=:all: -r /tmp/requirements-browser.txt && \
    rm /tmp/requirements-browser.txt

RUN mkdir -p /opt/camoufox-browser && \
    curl --connect-timeout 10 --max-time 300 -fsSL -o /tmp/camoufox.zip \
      "https://github.com/daijro/camoufox/releases/download/v${CAMOUFOX_VERSION}/camoufox-${CAMOUFOX_VERSION}-lin.x86_64.zip" && \
    echo "${CAMOUFOX_SHA256}  /tmp/camoufox.zip" | sha256sum -c - && \
    "$CAMOUFOX_PYTHON" -m zipfile -e /tmp/camoufox.zip /opt/camoufox-browser && \
    chmod -R 755 /opt/camoufox-browser && \
    rm /tmp/camoufox.zip

# Seed Camoufox's pinned fingerprint model for the non-root runtime user.
# Validate members before the package helper stamps them, preventing a runtime fetch.
RUN curl --connect-timeout 10 --max-time 60 -fsSL -o /tmp/fpgen-model.zip \
      https://github.com/scrapfly/fingerprint-generator/releases/download/model-2/2026/model-release.zip && \
    echo "6530b8322cdaa4ec042921c8d9a0369a0e6e0269ba636c01a7203e4a2f109936  /tmp/fpgen-model.zip" | sha256sum -c - && \
    "$CAMOUFOX_PYTHON" -c "from zipfile import ZipFile; from camoufox.fpgen_model import fpgen_data_dir, is_pinned, ensure_fpgen_model; ZipFile('/tmp/fpgen-model.zip').extractall(fpgen_data_dir()); assert is_pinned(), 'Fingerprint model differs from the Camoufox pin'; ensure_fpgen_model()" && \
    rm /tmp/fpgen-model.zip

WORKDIR /app

COPY package*.json ./

RUN timeout 300s npm ci --fetch-timeout=60000 --fetch-retries=1
COPY . .
COPY --from=cfsolve-builder /out/ /opt/cfsolve/

# A restrictive host umask can leave the build context unreadable for USER node.
RUN chmod -R a+rX /app /opt/cfsolve \
    && chmod 755 /app/docker-entrypoint.sh \
    && install -d -m 1777 /tmp/.X11-unix

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:3000/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/app/docker-entrypoint.sh"]
