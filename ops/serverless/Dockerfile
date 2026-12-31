FROM public.ecr.aws/lambda/nodejs@sha256:6720580baa6f3dbfb25849f4a3579f0e01b0d1ba836a3cdfc06519c8c0bb71c6 AS dependencies
WORKDIR /build
COPY package.json package-lock.json ./
COPY packages/api/package.json packages/api/package.json
COPY packages/bundle-parser/package.json packages/bundle-parser/package.json
COPY packages/cli/package.json packages/cli/package.json
COPY packages/embedding-sdk/package.json packages/embedding-sdk/package.json
COPY packages/headless-sdk/package.json packages/headless-sdk/package.json
COPY packages/headless-sdk-python/package.json packages/headless-sdk-python/package.json
COPY packages/mcp-server/package.json packages/mcp-server/package.json
COPY packages/migration-extractor/package.json packages/migration-extractor/package.json
COPY packages/o-interpreter/package.json packages/o-interpreter/package.json
COPY packages/parity/package.json packages/parity/package.json
COPY packages/query-engine/package.json packages/query-engine/package.json
COPY packages/web/package.json packages/web/package.json
RUN npm ci --no-audit --no-fund

FROM dependencies AS browser
# Test-tool acquisition only. This stage and its browser never enter runtime.
ADD --checksum=sha256:b6874fc0d7af15e16a15ef1b73177731f698c296c73d26aa4a90840c0777a338 https://github.com/Sparticuz/chromium/releases/download/v153.0.0/chromium-v153.0.0-pack.arm64.tar /browser/pack.tar
COPY ops/serverless/browser/package.json ops/serverless/browser/package-lock.json /browser/tool/
RUN npm ci --prefix /browser/tool --no-audit --no-fund
RUN --network=none node --input-type=module -e "import {createReadStream} from 'node:fs'; import {mkdir} from 'node:fs/promises'; import {createRequire} from 'node:module'; const require=createRequire('/browser/tool/node_modules/@sparticuz/chromium-min/package.json'); const {extract}=require('tar-fs'); await mkdir('/browser/pack'); await new Promise((resolve,reject)=>createReadStream('/browser/pack.tar').pipe(extract('/browser/pack')).on('finish',resolve).on('error',reject))"
ENV AWS_EXECUTION_ENV=AWS_Lambda_nodejs24.x
RUN --network=none node --input-type=module -e "import chromium from '/browser/tool/node_modules/@sparticuz/chromium-min/build/index.js'; await chromium.executablePath('/browser/pack')"
ENV OPENSIGHT_CHROMIUM=/tmp/chromium
ENV FONTCONFIG_PATH=/tmp/fonts
ENV LD_LIBRARY_PATH=/tmp/al2023/lib:/var/lang/lib:/lib64:/usr/lib64:/var/runtime:/var/runtime/lib:/var/task:/var/task/lib:/opt/lib

# All test workers and the release builder consume the same compiled inputs.
FROM browser AS compiled
COPY packages/ packages/
COPY fixtures/ fixtures/
COPY docs/api/ docs/api/
COPY ops/serverless/ci-workspaces.mjs ops/serverless/
RUN --network=none node ops/serverless/ci-workspaces.mjs prepare

FROM compiled AS prepared
COPY LICENSE README.md AGENTS.md SOLUTION_DESIGN.md ./
COPY .github/workflows/ .github/workflows/
COPY conformance/ conformance/
COPY docs/ docs/
COPY ops/serverless/ ops/serverless/
COPY site/ site/

FROM prepared AS test
# Standalone builds always test by default. CI gates publication on the separate jobs.
ARG TEST_SCHEDULE=full
RUN --network=none if [ "$TEST_SCHEDULE" = full ]; then node ops/serverless/ci-workspaces.mjs all; else test "$TEST_SCHEDULE" = matrix; fi
WORKDIR /build/packages/web
RUN --network=none VITE_OPENSIGHT_SERVERLESS=true ../../node_modules/.bin/vite build && VITE_OPENSIGHT_SERVERLESS=true node scripts/build-embed.mjs
WORKDIR /build
RUN --network=none node ops/serverless/package.mjs frontend /frontend
RUN --network=none node packages/web/scripts/build-demo.mjs && node packages/web/scripts/build-embed.mjs
RUN --network=none node site/check.mjs
RUN --network=none node ops/serverless/package-sites.mjs site packages/web/dist/opensight-demo.html /frontend
RUN --network=none node ops/serverless/connector-preflight.mjs /frontend

FROM test AS production
RUN --network=none npm prune --omit=dev --ignore-scripts --offline --no-audit --no-fund
RUN --network=none node ops/serverless/package.mjs runtime /runtime

FROM public.ecr.aws/lambda/nodejs@sha256:6720580baa6f3dbfb25849f4a3579f0e01b0d1ba836a3cdfc06519c8c0bb71c6 AS runtime
WORKDIR /var/task
COPY --from=production /runtime/ ./
RUN --network=none node --no-experimental-detect-module --no-experimental-require-module --input-type=module -e "await import('./packages/api/dist/aws-lambda.js')"
# Lambda supplies its unprivileged runtime identity; local acceptance uses --user.
CMD ["packages/api/dist/aws-lambda.handler"]
