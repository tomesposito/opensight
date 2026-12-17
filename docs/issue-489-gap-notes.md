# Responsive embed height (#489)

An offline Chromium check mounted the built SDK and frame pages at separate
origins with synthetic API responses. At 1,200 pixels wide, adding and then
removing a 900-pixel block produced these iframe heights in CSS pixels.

| Embed | Initial content | Expanded | Restored | At 390px wide |
| --- | ---: | ---: | ---: | ---: |
| Signed dashboard | 659 | 1,559 | 659 | 656 |
| Session dashboard | 615 | 1,515 | 615 | 620 |
| Full app, dashboard list | 488 | 1,388 | 488 | 480 |

With [automatic resizing](embed-sessions.md#responsive-iframe-height-489)
enabled, the frame document fit without a second vertical scrollbar. With it
off, the SDK delivered the same measurements and kept the iframe at 100%.
The dashboard measurements include the responsive padding around the frame.

## Fixed session shell at 64 parent origins

The first build exceeded the gateway limit in the #450 regression test.
Removing unused data, notebook and administration styles from the fixed
session shell saved 7,881 bytes. With 64 origins of 128 characters each,
the uncompressed response serialized to 2,085,138 bytes, leaving 12,014
bytes under the unchanged 2 MiB limit.

Using that shell with the sample sales table, screenshots before and after
the CSS trim matched byte for byte at widths of 1,200 and 390 CSS pixels.
At both widths the iframe grew by 900 pixels and returned to its original
height without a second vertical scrollbar.

## Static demo comparison

Using the #487 capture timing and [reference pairings](parity-measurement.md),
the rebuilt demo matched the #487 screenshots byte for byte at both editor
sizes and in the Ask O panel. Region-weighted pixel differences against the
QuickSight references were 41.2% for the classic editor, 33.9% for the
new look and 45.2% for Ask O. The default and Atlas preview frames
also matched the previous build. The preview has no live session.
