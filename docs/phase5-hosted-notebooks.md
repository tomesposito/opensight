# Hosted notebook availability (#581)

Hosted v1 does not offer notebooks. An authenticated GET for the list,
datasets, an individual notebook or its run history returns 404 with
`RESOURCE_NOT_FOUND`. The scoped equivalents have the same behavior.
The viewer and gateway reject writes and query strings. The API does
not start a notebook run.

Publish both generated viewer copies with the release. While an older
viewer is active, the on-demand client also recognizes an unreadable
403 on the list probe. A structured denial, a sign-in error or an outage
still shows an error. Local and organization API notebooks are unchanged.

## Browser comparison

The packaged hosted app showed one availability notice, no error banner
and no list card for both the previous empty 403 and the JSON 404. The
two screenshots were identical at 1440 × 960. The rebuilt static demo
matched the reference at 1440 × 1000. Its local notebook screen and the
README tour are unchanged.

## Local clock adjustments

Local and organization runs use a monotonic timer for whole-millisecond
cell durations. The displayed execution timestamp still uses wall time.
This keeps a clock adjustment during a cell from producing a negative
duration that fails notebook storage validation. Access checks and
stored record validation stay in place.
