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

## Static demo comparison

The rebuilt demo matched the previous build byte for byte in captures of
both editor sizes and the Ask O panel. Region-weighted pixel differences
against the QuickSight references were 41.2% for the classic editor, 33.8%
for the new look and 45.4% for Ask O. The default and Atlas preview frames
also matched the previous build. The preview has no live session.
