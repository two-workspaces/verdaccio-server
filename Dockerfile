# Verdaccio from its official image, pinned, with a thin start script for Railway.
# 7.x is upstream's stable line (6.x only gets security fixes, until June 2027). Bump the tag to upgrade.
FROM verdaccio/verdaccio:7.2.0

# Railway mounts volumes owned by root: the entrypoint hands the volume to upstream's own
# unprivileged user, then runs everything else as that user.
USER root
RUN apk add --no-cache su-exec && test -f /usr/local/lib/node_modules/verdaccio/bin/verdaccio

COPY railway/ /railway/
RUN chmod 0755 /railway/entrypoint.sh

ENTRYPOINT ["dumb-init", "--", "/railway/entrypoint.sh"]
CMD []
