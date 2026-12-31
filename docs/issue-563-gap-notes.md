# TypeScript migration (#563)

After a clean install, all 11 TypeScript workspaces and the CI compiler
resolved to 7.1.2. Only [the edge generator](../ops/serverless/build-edge.mjs)
imports the `typescript5` alias pinned to 5.9.3. It uses the compiler API
to transform the shared ingress code for ES5. Revisit the pin when the
TypeScript 7 compiler API stabilizes.

Running `node ops/serverless/build-edge.mjs --check` confirmed that both
checked-in viewer scripts still match the generator.

## Static demo

Clean builds before and after the migration produced byte-identical
`opensight-demo.html` files. Chromium opened the rebuilt demo from disk
without page errors or HTTP requests.

The [reference comparison](parity-measurement.md) measured region-weighted
pixel differences of 41.2% for the classic editor, 33.9% for the new look
and 45.2% for the AI Assistant answering “revenue by region”.
