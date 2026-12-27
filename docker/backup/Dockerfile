# Backup service: Postgres client and server tools (the server is used for restore tests), plus
# age for encryption and rclone for the off-site copy.
FROM postgres:17-alpine
RUN apk add --no-cache age rclone tar
COPY backup.sh /usr/local/bin/finfolio-backup
RUN chmod 755 /usr/local/bin/finfolio-backup
ENTRYPOINT ["finfolio-backup"]
