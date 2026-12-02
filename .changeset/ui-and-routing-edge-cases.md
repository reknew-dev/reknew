---
'reknew': patch
---

Defer `<Image placeholder="reuse">` performance resource lookup until after client mount to avoid hydration mismatches, validate HTML attribute names in `renderHeadElements`, sort routes segment-by-segment by specificity (`static > :param > *catchAll`), and escape regex metacharacters in static route segments.
