#!/usr/bin/env bash
set -euo pipefail

dir="${1:-.}"
max_attempts="${GO_MOD_DOWNLOAD_ATTEMPTS:-3}"
delay="${GO_MOD_DOWNLOAD_BACKOFF_SECONDS:-2}"
proxy="${GOPROXY:-https://proxy.golang.org,direct}"

if [[ ! -f "$dir/go.mod" ]]; then
  exit 0
fi

attempt=1
while true; do
  if (cd "$dir" && GOPROXY="$proxy" go mod download); then
    exit 0
  fi
  status=$?
  if (( attempt >= max_attempts )); then
    echo "go mod download failed in $dir after $attempt attempts (exit $status)" >&2
    exit "$status"
  fi
  echo "go mod download failed in $dir (attempt $attempt/$max_attempts, exit $status); retrying in ${delay}s..." >&2
  sleep "$delay"
  attempt=$((attempt + 1))
  delay=$((delay * 2))
done
