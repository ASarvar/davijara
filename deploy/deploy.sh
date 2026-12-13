#!/usr/bin/env bash
# Builds the app and atomically cuts the running server over to the new
# build. Run this ON THE SERVER, from a checkout of the repo.
#
# One-time setup this script assumes is already done:
#   useradd --system --home /var/www/davijara davijara
#   mkdir -p /var/www/davijara/{releases,shared}
#   chown -R davijara:davijara /var/www/davijara
#   # then, as the davijara user, create /var/www/davijara/shared/.env with
#   # the real NEXT_PUBLIC_SITE_URL / NEXT_PUBLIC_BASE_PATH /
#   # LISTINGS_API_URL / API_USER / API_PASSWORD values (see .env.example)
#   # and: chmod 600 that file.
#   cp deploy/davijara.service /etc/systemd/system/
#   systemctl daemon-reload && systemctl enable davijara
#   # and put deploy/nginx-site-location.conf's `location /site` block into
#   # the existing davijara.uz vhost, then: nginx -t && systemctl reload nginx
#
# NOTE: neither the systemd unit nor the nginx block is re-copied by this
# script. Changing either in the repo means copying it across by hand again.
#
# Re-run this same script for every future deploy.

set -euo pipefail

APP_DIR="/var/www/davijara"
ENV_FILE="$APP_DIR/shared/.env"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RELEASE_DIR="$APP_DIR/releases/$(date +%Y%m%d%H%M%S)"

if [ ! -f "$ENV_FILE" ]; then
  echo "Missing $ENV_FILE — see the one-time setup notes at the top of this script." >&2
  exit 1
fi

cd "$REPO_DIR"

# The pull below can rewrite THIS file while bash is still executing it, and
# bash reads a script lazily, by byte offset: the rest of the run then follows
# the old text (or garbage at shifted offsets), never the new one. Hit for real
# on 2026-12-12 — a pull that brought the webpack auto-select still built with
# Turbopack and failed. So after pulling, the script re-executes the freshly
# pulled copy, which skips straight past this block. The whole `if` is one
# compound command, so bash has parsed all of it, exec included, before the
# pull runs.
if [ -z "${DEPLOY_PULLED:-}" ]; then
  echo "==> Pulling latest"
  # The previous deploy's `npm install` (below) may have rewritten the
  # lockfile under the server's older npm. Left in place, that local edit makes
  # the next `git pull --ff-only` refuse as soon as upstream touches
  # package-lock.json too. The server never authors lockfile changes, so
  # discarding them here is always safe.
  git checkout -- package-lock.json
  git pull --ff-only
  DEPLOY_PULLED=1 exec bash "$REPO_DIR/deploy/deploy.sh" "$@"
fi

echo "==> Installing dependencies"
# `npm install`, not `npm ci`. ci demands the lockfile be byte-exact for the
# npm version running it, and that check itself has version-to-version
# quirks: this lockfile was generated with npm 10.9.0 and `npm ci` on the
# server's 10.8.2 rejected it (EUSAGE, over transitive deps this repo does
# not even declare directly — @swc/helpers, picomatch). A plain local
# `npm install` against the same lockfile made zero changes, confirming the
# lockfile itself is fine and this was a cross-version validation false
# positive, not real drift. `install` reconciles quietly instead of hard
# failing on it — the right tradeoff for a single low-frequency-deploy
# server, where ci's extra byte-for-byte strictness buys little.
npm install

# NEXT_PUBLIC_* values are baked into the client bundle at build time, not
# read at runtime — the build step needs the real env, not just the systemd
# unit's EnvironmentFile (which only affects the running server afterward).
echo "==> Building (env from $ENV_FILE)"

# CRLF check. A .env pasted together on Windows carries \r at every line end,
# and that breaks BOTH readers of this file, differently:
#   · bash `source` treats the \r as a command  -> "$'\r': command not found"
#     and, under `set -e`, kills this script mid-build. Seen for real.
#   · systemd's EnvironmentFile= does NOT fail — it silently folds the \r into
#     the VALUE, so PORT becomes "3001\r" and LISTINGS_API_URL gets a trailing
#     carriage return. That one produces confusing runtime errors, not a clear
#     parse error, which is the more dangerous of the two.
# Stripping it below only fixes the build; systemd still reads the raw file,
# so the file itself has to be repaired. Refusing to continue is the honest
# option — this is a credentials file, so it is not edited automatically here.
# Detected via `od`, not `grep $'\r'`: some greps read in text mode and
# translate CRLF away before the pattern ever sees it, so the check silently
# passes on a file that is genuinely broken. `od -c` renders a carriage
# return as the literal two-character text \r, which greps reliably. Both
# branches were verified against a CRLF file and a clean LF one.
if od -c "$ENV_FILE" | grep -q '\\r'; then
  echo "$ENV_FILE has Windows (CRLF) line endings." >&2
  echo "systemd reads this file directly and would fold the \\r into every value." >&2
  echo "Fix it with:" >&2
  echo "  sudo sed -i 's/\\r\$//' $ENV_FILE" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

# Turbopack by default (the project's documented build engine — see
# CLAUDE.md). BUILD_FLAGS is an escape hatch for the build engine only, e.g.
#   BUILD_FLAGS=--webpack bash deploy/deploy.sh
#
# Worth knowing on this box: `next build` once died with a bare "Bus error"
# (SIGBUS) under BOTH engines. The cause was not the engine — it was stale
# native binaries left by an `npm install` run under Node 18 before the
# runtime was upgraded; `npm install` afterwards reported "up to date" and
# rebuilt nothing. `rm -rf node_modules && npm install` fixed it and Turbopack
# was never re-tested against the clean tree. If a build ever SIGBUSes again,
# try that reinstall first, and only then reach for --webpack.
#
# Turbopack cannot run on markaz at all: it needs Next's native SWC binary,
# which requires glibc >= 2.29, and Ubuntu 18.04 ships 2.27. Next then falls
# back to WASM bindings, which Turbopack refuses ("Turbopack is not supported
# on this platform ... only WebAssembly bindings were loaded"). Webpack works
# with the WASM bindings, so it is picked automatically on such a box — an
# explicit BUILD_FLAGS still wins.
if [ -z "${BUILD_FLAGS+x}" ]; then
  # `|| true`: under pipefail a getconf with no GNU_LIBC_VERSION (non-glibc
  # box) would otherwise fail this assignment and set -e would end the deploy
  # silently, before the empty-value check below could run.
  glibc="$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}' || true)"
  if [ -n "$glibc" ] && [ "$(printf '%s\n' "$glibc" 2.29 | sort -V | head -n1)" != "2.29" ]; then
    echo "glibc $glibc < 2.29: no native SWC, building with webpack"
    BUILD_FLAGS=--webpack
  fi
fi
# shellcheck disable=SC2086
npm run build -- ${BUILD_FLAGS:-}

echo "==> Assembling release at $RELEASE_DIR"
mkdir -p "$RELEASE_DIR"
cp -r .next/standalone/. "$RELEASE_DIR/"
# Not included in `standalone` by design — Next's own docs call this out.
#
# The nested path is `.next/standalone/.next/static`, matching this repo's
# DEFAULT distDir. next.config.ts lets that be overridden with
# NEXT_DIST_DIR (used locally to measure a build without a live dev server
# fighting over the same folder) — verified that with such an override the
# standalone build mirrors the custom name instead (e.g.
# `standalone/.next-prod/`). This script deliberately never sets that env
# var, so `.next/static` is the right path here; if a future CI pipeline
# does set NEXT_DIST_DIR for its own build step, this line has to change to
# match.
cp -r .next/static "$RELEASE_DIR/.next/static"
cp -r public "$RELEASE_DIR/public"

# Next creates this lazily, on its first cache write — but the systemd unit
# bind-mounts it as its one writable path under ProtectSystem=strict, and a
# missing bind-mount source makes the whole namespace setup fail
# (status=226/NAMESPACE, hit for real on the first deploy). Creating it here
# means the path always exists before the service is asked to start.
mkdir -p "$RELEASE_DIR/.next/cache"

# This script runs as root; the service runs as `davijara` (User= in the
# unit). Without this the whole release stays root-owned and the app cannot
# write the very cache directory the unit grants it — a failure that would
# only surface later, at the first cache write, rather than at startup.
sudo chown -R davijara:davijara "$RELEASE_DIR"

echo "==> Switching current -> $RELEASE_DIR"
ln -sfn "$RELEASE_DIR" "$APP_DIR/current"

echo "==> Restarting service"

# Clear any rate-limit lockout from a PREVIOUS broken release first.
#
# The unit sets StartLimitBurst=5 so a crash-loop stops instead of retrying
# forever. The side effect: once tripped, systemd refuses every further start
# for StartLimitIntervalSec — including this one — with "Start request
# repeated too quickly", and reports it as a failure of the new deploy even
# though the new release is fine. Seen exactly that: the symlink had just been
# repointed at a good build and the restart was still refused because of
# failures from minutes earlier.
#
# Safe here because a deploy is precisely the moment the old failure stops
# being relevant. `|| true` since it errors when the unit is not in a failed
# state, which is the normal case.
sudo systemctl reset-failed davijara || true

sudo systemctl restart davijara
sleep 1
systemctl is-active --quiet davijara && echo "davijara is running" || {
  echo "davijara failed to start — check: journalctl -u davijara -n 50" >&2
  exit 1
}

echo "==> Pruning old releases (keeping the last 5)"
cd "$APP_DIR/releases"
ls -1t | tail -n +6 | xargs -r -I{} rm -rf -- {}

echo "Done."
