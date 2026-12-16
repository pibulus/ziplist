// Named imports let Rollup tree-shake @dicebear/collection instead of bundling
// all 30 avatar styles (~2MB) when avatarService dynamically imports DiceBear.
import { createAvatar } from "@dicebear/core";
import { thumbs } from "@dicebear/collection";

export function createThumbsAvatar(options) {
  return createAvatar(thumbs, options);
}
