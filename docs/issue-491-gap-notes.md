# Interactive embed sandbox (#491)

Chromium mounted the [sandbox](embedding-config.md#interactive-embed-sandbox-491)
through Vite against the hosted API with synthetic SQLite data. Port 3000 was
occupied, so the check used a temporary Vite configuration pointing issuance
at a different loopback port. Missing and foreign parent origins received
HTTP 403 from the dev handler.

The registered reader saw the expected total of 40. Sending `setFilter`
produced a `filterState` event, and `refresh` fetched content again. The
dashboard ignored `navigate` as expected. Re-issuing changed the session ID.
Revocation disabled actions, and Destroy removed the frame.

An anonymous session reached `ready` on an empty dashboard. The protected
dataset required session tags, which the sandbox does not supply. Its frame
reported an error and kept actions disabled. The log contained no API token
or bootstrap. The page fit at 390 CSS pixels wide.

The rebuilt static demo and all three [reference captures](parity-measurement.md)
matched the previous build byte for byte. Region-weighted pixel differences
against the QuickSight references remained 41.2% for the classic editor,
33.9% for the new look and 45.2% for Ask O.
