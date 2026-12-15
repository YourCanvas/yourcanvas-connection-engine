FROM node:26-trixie-slim@sha256:abe7e5a82b61a8ef67b315b85497c9e65173387ccf2f4a029248184b8e020be5 AS base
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
