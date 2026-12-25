FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base
# The browsers run as the user yce, never as root: Chromium sandboxes web pages only for an ordinary user.
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium chromium-l10n chromium-sandbox tigervnc-standalone-server xdotool fonts-liberation ca-certificates tzdata \
  && cd /tmp && apt-get download novnc && dpkg-deb -x novnc_*.deb /tmp/novnc && mv /tmp/novnc/usr/share/novnc /usr/share/novnc \
  && rm -rf /tmp/novnc /tmp/novnc_*.deb && cd / \
  && rm -rf /var/lib/apt/lists/* \
  && useradd --create-home --uid 1001 yce
# The sign-in view shows only the site: no browser pages (chrome://sandbox alone stays, for the image's own test),
# DevTools, page source, files, downloads, private or guest windows. DeveloperToolsAvailability is left out: it shuts
# the debugging protocol the runs are driven through.
COPY image/chromium-policy.json /etc/chromium/policies/managed/yourcanvas.json

FROM base AS packages
RUN npm install -g --no-audit --no-fund pnpm@12.21.0 && rm -rf /root/.npm
WORKDIR /app
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile --prod && rm -rf /root/.cache /root/.local/share/pnpm

FROM base
WORKDIR /app
COPY --from=packages /app/node_modules ./node_modules
COPY . .
USER yce
