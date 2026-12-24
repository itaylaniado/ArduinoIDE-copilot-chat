#!/bin/sh
# Build the files students install from. Upload the contents of .build/txp-release to txpclass.com/copilot/.
set -eu
cd "$(dirname "$0")/../.."
out=.build/txp-release

npx tsx script/txp/build.ts
rm -rf "$out"
mkdir -p "$out"
root=$PWD
(cd .build/txp-extension && "$root/node_modules/.bin/vsce" package --no-dependencies -o "$root/$out/txp-copilot.vsix")
cp script/txp/install.sh script/txp/install.ps1 "$out/"
cd "$out"
shasum -a 256 txp-copilot.vsix > txp-copilot.vsix.sha256
# Installed copies read this once a day to see if there is a newer version.
version=$(node -p "require('$root/.build/txp-extension/package.json').version")
printf '{ "version": "%s", "sha256": "%s" }\n' "$version" "$(cut -d ' ' -f 1 txp-copilot.vsix.sha256)" > latest.json
echo "Ready: $out"
live=$(curl -fsS -m 10 https://txpclass.com/copilot/latest.json 2>/dev/null | sed -n 's/.*"version": *"\([0-9.]*\)".*/\1/p' || true)
if [ -n "$live" ] && [ "$(printf '%s\n%s\n' "$live" "$version" | sort -t. -k1,1n -k2,2n -k3,3n | tail -1)" = "$live" ]; then
	echo "WARNING: the site already offers $live, so students will not be asked to update to $version."
	echo "Raise VERSION in script/txp/build.ts and run this again."
fi
ls -l
