#!/bin/sh
# Rebuilds lib/vendor/claude-sdk.js: Anthropic's official SDK and zod packed into one file, so
# Cloudflare has nothing to install when it builds the site (like public/vendor/supabase-*.js).
# Run from the project folder:  sh tools/build-claude-sdk.sh            (latest versions)
#                           or:  sh tools/build-claude-sdk.sh 1.23.0 4.6.7
set -e
SDK=${1:-latest}; ZOD=${2:-latest}
TMP=$(mktemp -d)
cd "$TMP"
npm init -y >/dev/null
npm install --silent "@anthropic-ai/sdk@$SDK" "zod@$ZOD" esbuild >/dev/null
V_SDK=$(node -p "require('@anthropic-ai/sdk/package.json').version"); V_ZOD=$(node -p "require('zod/package.json').version")
cat > entry.js <<'JS'
export { default as Anthropic } from '@anthropic-ai/sdk';
export { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
export { z } from 'zod';
JS
npx esbuild entry.js --bundle --format=esm --platform=neutral --target=es2022 --minify \
  --main-fields=module,main --conditions=workerd,worker,browser \
  --banner:js="// @anthropic-ai/sdk $V_SDK + zod $V_ZOD, bundled by tools/build-claude-sdk.sh. Do not edit." \
  --outfile=out.js --log-level=warning
cd - >/dev/null
cp "$TMP/out.js" lib/vendor/claude-sdk.js
rm -rf "$TMP"
echo "lib/vendor/claude-sdk.js: @anthropic-ai/sdk $V_SDK + zod $V_ZOD ($(wc -c < lib/vendor/claude-sdk.js) bytes)"
