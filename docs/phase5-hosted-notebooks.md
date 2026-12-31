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
