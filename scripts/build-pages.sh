#!/usr/bin/env bash
# Build the public site with the self-contained browser demo, without any native binaries.
set -euo pipefail
cd "$(dirname "$0")/.."

npm --prefix apps/desktop run offline
out=dist/pages
mkdir -p "$out/demo"
install -m644 site/{.nojekyll,index.html,style.css,site.js,icon.svg,inter.woff2,Inter-LICENSE.txt,terminal.png,files.png,database.png,editor.png} "$out/"
install -m644 LICENSE "$out/"
install -m644 apps/desktop/dist-offline/index.html "$out/demo/"
printf 'Built %s\n' "$out"
