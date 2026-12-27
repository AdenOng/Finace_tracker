#!/bin/sh
# Finfolio backup service. Runs for ever; once a day, or within a minute of Admin -> Data asking:
#   1. pg_dump of the database            -> finfolio-<ts>.dump
#   2. archive of the uploaded statements -> finfolio-uploads-<ts>.tar.gz (only when they changed)
#   3. an encrypted copy of both sent off-site, when BACKUP_REMOTE is set
#   4. every BACKUP_VERIFY_DAYS, restore the newest dump into a throwaway server and check it
# The app reads the results from $BACKUPS/control (see src/server/modules/backups.ts).
#
#   finfolio-backup          run the service
#   finfolio-backup once     one backup, off-site copy and restore test, then exit
#   finfolio-backup prune    only remove files past BACKUP_RETENTION_DAYS, then exit
set -u
umask 077

BACKUPS=${BACKUPS:-/backups}
UPLOADS=${UPLOADS:-/uploads}
CONTROL=$BACKUPS/control
RETENTION=${BACKUP_RETENTION_DAYS:-14}
VERIFY_DAYS=${BACKUP_VERIFY_DAYS:-7}
REMOTE=${BACKUP_REMOTE:-}
RECIPIENT=${BACKUP_AGE_RECIPIENT:-}
OWNER=${BACKUP_UID:-1000}
DB_HOST=${DB_HOST:-db}

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# Status files are read by the app, which runs as another user.
put() { printf '%s\n' "$2" > "$CONTROL/$1"; chmod 644 "$CONTROL/$1"; }

# publish <partial> <final>: the app only ever sees finished files it is allowed to read.
publish() { chown "$OWNER:$OWNER" "$1" && chmod 600 "$1" && mv "$1" "$2"; }

dump_database() {
  out=$BACKUPS/finfolio-$1.dump
  if pg_dump -h "$DB_HOST" -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc \
    -f "$out.partial" 2> "$CONTROL/last-error"; then
    publish "$out.partial" "$out" && return 0
  fi
  rm -f "$out.partial"
  return 1
}

# Statement files never change once written, so names and sizes identify the whole set.
uploads_signature() {
  (cd "$UPLOADS" && find . -type f -exec stat -c '%n %s' {} + | sort | sha256sum | cut -d' ' -f1)
}

archive_uploads() {
  [ -d "$UPLOADS" ] || return 0
  signature=$(uploads_signature)
  newest=$(ls "$BACKUPS"/finfolio-uploads-*.tar.gz 2> /dev/null | tail -n 1)
  if [ -n "$newest" ] && [ "$signature" = "$(cat "$CONTROL/uploads-signature" 2> /dev/null)" ]; then
    return 0
  fi
  out=$BACKUPS/finfolio-uploads-$1.tar.gz
  if tar -C "$UPLOADS" -czf "$out.partial" . 2> "$CONTROL/last-error" &&
    publish "$out.partial" "$out"; then
    put uploads-signature "$signature"
    return 0
  fi
  rm -f "$out.partial"
  return 1
}

# Financial records leave this machine only encrypted, so a remote without a key is an error.
copy_offsite() {
  [ -n "$REMOTE" ] || return 0
  if [ -z "$RECIPIENT" ]; then
    put last-offsite "failed $(now) Set BACKUP_AGE_RECIPIENT: backups are only sent off-site encrypted."
    return 1
  fi
  rm -rf /tmp/offsite && mkdir -p /tmp/offsite
  # Compared by name: a file already off-site is never encrypted or uploaded again.
  sent=$(rclone lsf "$REMOTE" 2> /dev/null)
  for file in "$BACKUPS"/finfolio-*.dump "$BACKUPS"/finfolio-uploads-*.tar.gz; do
    [ -f "$file" ] || continue
    name=$(basename "$file").age
    printf '%s\n' "$sent" | grep -qxF "$name" && continue
    if ! { age -r "$RECIPIENT" -o "/tmp/offsite/$name" "$file" &&
      rclone copyto "/tmp/offsite/$name" "$REMOTE/$name"; } 2> /tmp/offsite-error; then
      put last-offsite "failed $(now) $(tr '\n' ' ' < /tmp/offsite-error | cut -c1-300)"
      rm -rf /tmp/offsite
      return 1
    fi
    rm -f "/tmp/offsite/$name"
  done
  rm -rf /tmp/offsite
  put last-offsite "ok $(now) $REMOTE"
}

# A backup nobody has restored is a guess. This restores the newest dump into a private server
# inside this container and checks that the tables and their rows are there; the live database is
# never touched.
verify_restore() {
  newest=$(ls "$BACKUPS"/finfolio-[0-9]*.dump 2> /dev/null | tail -n 1)
  [ -n "$newest" ] || return 0
  dir=/tmp/verify
  rm -rf "$dir" && mkdir -p "$dir" && cp "$newest" "$dir/dump" && chown -R postgres "$dir"
  as() { gosu postgres "$@"; }
  if as initdb -D "$dir/data" -A trust > "$dir/log" 2>&1 &&
    as pg_ctl -D "$dir/data" -w -o "-k $dir -c listen_addresses=" start > /dev/null 2>> "$dir/log" &&
    as createdb -h "$dir" check 2>> "$dir/log" &&
    as pg_restore -h "$dir" -d check --no-owner --no-privileges --exit-on-error "$dir/dump" 2>> "$dir/log"; then
    counts=$(as psql -h "$dir" -d check -At -F ' ' -c \
      'select (select count(*) from "user"), (select count(*) from financial_account), (select count(*) from "transaction")' 2>> "$dir/log")
  else
    counts=
  fi
  as pg_ctl -D "$dir/data" -m immediate stop > /dev/null 2>&1
  if [ -n "$counts" ]; then
    # ok <time> <file> <users> <accounts> <transactions>
    put last-verify "ok $(now) $(basename "$newest") $counts"
  else
    put last-verify "failed $(now) $(basename "$newest") $(tail -n 3 "$dir/log" | tr '\n' ' ' | cut -c1-300)"
  fi
  rm -rf "$dir"
  [ -n "$counts" ]
}

verify_due() {
  [ "$VERIFY_DAYS" -gt 0 ] || return 1
  [ -z "$(find "$CONTROL/last-verify" -mtime -"$VERIFY_DAYS" 2> /dev/null)" ]
}

# finfolio-20260901-020000.dump and finfolio-uploads-20260901-020000.tar.gz -> 20260901020000
stamp() { basename "$1" | tr -cd 0-9; }

expired() { [ -n "$(find "$1" -mtime +"$RETENTION" 2> /dev/null)" ]; }

prune() {
  dumps=$(ls "$BACKUPS"/finfolio-[0-9]*.dump 2> /dev/null)
  # Without a dump there is nothing the archives belong to, and no reason to thin them out.
  [ -n "$dumps" ] || return 0
  # The newest always stays, however old: a stopped backup must not erase the last one.
  newest=$(printf '%s\n' "$dumps" | tail -n 1)
  oldest=
  for file in $dumps; do
    if [ "$file" != "$newest" ] && expired "$file"; then
      rm -f "$file"
    else
      oldest=${oldest:-$file}
    fi
  done
  # Statements are archived only when they change, so a dump belongs with the last archive made
  # before it, which can be much older. Only archives that no remaining dump needs may go.
  needed=
  for file in $(ls "$BACKUPS"/finfolio-uploads-[0-9]*.tar.gz 2> /dev/null); do
    [ "$(stamp "$file")" -le "$(stamp "$oldest")" ] || break
    [ -n "$needed" ] && expired "$needed" && rm -f "$needed"
    needed=$file
  done
}

run_backup() {
  # Marked before the request is cleared, so the app always sees one or the other.
  put in-progress "$(now)"
  rm -f "$CONTROL/run-now"
  ts=$(date +%Y%m%d-%H%M%S)
  if dump_database "$ts" && archive_uploads "$ts"; then
    put last-run "ok $(now) finfolio-$ts.dump"
    echo "backup $ts ok"
  else
    put last-run "failed $(now)"
    echo "backup $ts failed: $(cat "$CONTROL/last-error")" >&2
    failed=1
  fi
  chmod 644 "$CONTROL/last-error" 2> /dev/null
  copy_offsite || { echo "off-site copy failed" >&2; failed=1; }
  prune
}

if [ "${1:-}" = prune ]; then
  prune
  exit 0
fi

mkdir -p "$CONTROL" && chmod 777 "$CONTROL"
# A dump interrupted by a restart never finished; do not report it as in progress.
rm -f "$CONTROL/in-progress" "$BACKUPS"/*.partial
failed=0

if [ "${1:-}" = once ]; then
  run_backup
  verify_restore || failed=1
  rm -f "$CONTROL/in-progress"
  exit "$failed"
fi

last=0
while true; do
  time=$(date +%s)
  put heartbeat "$(now)"
  if [ -f "$CONTROL/run-now" ] || [ $((time - last)) -ge 86400 ]; then
    run_backup
    verify_due && { verify_restore || echo "restore test failed" >&2; }
    rm -f "$CONTROL/in-progress"
    last=$time
  fi
  sleep 60
done
