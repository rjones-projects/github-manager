#!/bin/sh
set -e

# Let git (used by terraform init to fetch the module) authenticate to github.com with
# GITHUB_TOKEN. The helper reads the variable when git runs, so the token is never stored.
git config --global credential.https://github.com.helper \
  '!f() { test "$1" = get && echo username=x-access-token && echo "password=${GITHUB_TOKEN}"; }; f'

mkdir -p "$DATA_DIR" "$TF_DIR" "$TF_PLUGIN_CACHE_DIR"
exec "$@"
