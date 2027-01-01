#!/usr/bin/env bash
# Use only selected source files. This also works with an extracted source ZIP.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd -P)
repo=$(cd "$here/../.." && pwd -P)
cd "$here"
desktop=apps/ante-desktop
mobile=apps/ante-mobile
files=(
  LICENSE packages/ante-identity/src packages/ante-models/src
  "$desktop"/{src,vite.config.ts,package.json,package-lock.json,CHANGELOG.md,licenses,LICENSE,NOTICE,public,tsconfig.json,tsconfig.node.json}
  "$desktop"/scripts/{changelog.mjs,changelog-parse.mjs}
  "$mobile"/{src,assets/images,package.json,package-lock.json,licenses,LICENSE,LICENSE-EXPO-TEMPLATE}
)
if [[ -L .src || ( -e .src && ! -f .src/.ante-web-inputs ) ]]; then
  echo 'Move the existing apps/web/.src aside before preparing the tour.' >&2
  exit 1
fi
modules="../.src/$desktop/node_modules"
if [[ -L app/node_modules ]]; then
  [[ $(readlink app/node_modules) == "$modules" ]] || { echo 'Unexpected app/node_modules link.' >&2; exit 1; }
elif [[ -e app/node_modules ]]; then
  echo 'Move apps/web/app/node_modules aside before preparing the tour.' >&2
  exit 1
fi
install_modules() {
  (cd "$1" && npm ci --ignore-scripts --no-audit --no-fund)
}
scratch=$(mktemp -d "$here/.tour-source.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/input"
COPYFILE_DISABLE=1 tar -C "$repo" --exclude=node_modules -cf - "${files[@]}" | tar -x -C "$scratch/input"
install_modules "$scratch/input/$desktop"
install_modules "$scratch/input/$mobile"
install_modules "$here"
touch "$scratch/input/.ante-web-inputs"
if [[ -d .src ]]; then mv .src "$scratch/old"; fi
mv "$scratch/input" .src
if [[ ! -L app/node_modules ]]; then ln -s "$modules" app/node_modules; fi
echo 'Prepared the local Ante tour.'
