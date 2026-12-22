# Puente Asterisk Anura ⇄ LiveKit SIP. La config se genera al arrancar desde las variables del
# contenedor (env_file), así las credenciales nunca quedan en la imagen.
FROM ubuntu:22.04
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends asterisk python3 \
 && rm -rf /var/lib/apt/lists/*
COPY pjsip.conf.template extensions.conf.template rtp.conf.template modules.conf render.py /opt/puente/
COPY docker-entrypoint.sh /opt/puente/
RUN chmod +x /opt/puente/docker-entrypoint.sh
ENTRYPOINT ["/opt/puente/docker-entrypoint.sh"]
