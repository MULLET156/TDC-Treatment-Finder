# Treatment Finder for the office server (TrueNAS SCALE / Docker).
# Published as ghcr.io/mullet156/tdc-treatment-finder (:<version> and :latest).
#
# It runs scripts/runner.js, which starts the Treatment Finder with the settings in /config/.env
# and, once a day, installs newer regular releases from GitHub (checked, with automatic
# rollback). In the one-file install it also follows the Dashboard's update.json and writes
# version.json (/config/shared). Set AUTO_UPDATE=off to stay on the version in the image.
#
#   docker run --rm -v /srv/finder:/config ghcr.io/mullet156/tdc-treatment-finder node scripts/init.js /config
#   docker run -d --name finder --network host --restart unless-stopped -v /srv/finder:/config ghcr.io/mullet156/tdc-treatment-finder
#
# See docs/truenas.md.
FROM node:22-alpine
LABEL org.opencontainers.image.source="https://github.com/MULLET156/TDC-Treatment-Finder" \
      org.opencontainers.image.description="TDC Office module: Treatment Finder (read only, built-ins only, self-updating)"
WORKDIR /app
COPY package.json server.js ./
COPY lib ./lib
COPY public ./public
COPY vendor ./vendor
COPY scripts/runner.js scripts/init.js ./scripts/
# AUTO_UPDATE is left unset so the Dashboard's update.json decides (CONTRACT §10);
# set it in the YAML to override.
ENV NODE_ENV=production UPDATE_HOUR=3 PORT=3102
# The TrueNAS "apps" user, the same as the gateway.
USER 568:568
EXPOSE 3102
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3102)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "scripts/runner.js", "/config"]
