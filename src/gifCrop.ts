import { parseGIF, decompressFrames } from "gifuct-js";
import { GIFEncoder, quantize, applyPalette } from "gifenc";

export type CropRect = { x: number; y: number; width: number; height: number };

/**
 * Crop an animated GIF while preserving its animation.
 *
 * Strategy:
 *  1. Decode all frames of the source GIF.
 *  2. Compose each frame onto a full-size canvas (respecting frame disposal
 *     rules so transparent regions behave correctly across frames).
 *  3. For each composed frame, draw the cropped region onto an output canvas,
 *     read its RGBA pixels, quantize to a 256-color palette and write to a new
 *     animated GIF via `gifenc`.
 *  4. Return the result as a base64 `data:image/gif;base64,...` URL.
 *
 * Notes:
 *  - `rect` is in natural source-pixel coordinates (matches cropperjs
 *    `getData()` output).
 *  - Disposal type 3 (restore-to-previous) is best-effort.
 */
export async function cropAnimatedGif(src: string, rect: CropRect): Promise<string> {
  // 1. Load bytes (works for data: URLs, blob: URLs, and http(s) URLs).
  const buf = await (await fetch(src)).arrayBuffer();
  const parsed = parseGIF(buf);
  const frames = decompressFrames(parsed, true);
  if (!frames.length) throw new Error("GIF has no frames");

  const gifWidth = parsed.lsd.width;
  const gifHeight = parsed.lsd.height;

  // Clamp crop rect to GIF bounds.
  const cx = Math.max(0, Math.min(Math.floor(rect.x), gifWidth - 1));
  const cy = Math.max(0, Math.min(Math.floor(rect.y), gifHeight - 1));
  const cw = Math.max(1, Math.min(Math.floor(rect.width), gifWidth - cx));
  const ch = Math.max(1, Math.min(Math.floor(rect.height), gifHeight - cy));

  // Composed canvas holds the running composited state.
  const composed = document.createElement("canvas");
  composed.width = gifWidth;
  composed.height = gifHeight;
  const composedCtx = composed.getContext("2d", { willReadFrequently: true });
  if (!composedCtx) throw new Error("Canvas 2D context unavailable");
  composedCtx.clearRect(0, 0, gifWidth, gifHeight);

  // Patch canvas holds the current frame's RGBA patch.
  const patchCanvas = document.createElement("canvas");
  const patchCtx = patchCanvas.getContext("2d");
  if (!patchCtx) throw new Error("Canvas 2D context unavailable");

  // Output cropped canvas.
  const out = document.createElement("canvas");
  out.width = cw;
  out.height = ch;
  const outCtx = out.getContext("2d", { willReadFrequently: true });
  if (!outCtx) throw new Error("Canvas 2D context unavailable");

  const encoder = GIFEncoder();

  for (const frame of frames) {
    const { dims, patch, delay, disposalType } = frame;

    // For disposal type 3 (restore-to-previous), snapshot the area first.
    let saved: ImageData | null = null;
    if (disposalType === 3) {
      try {
        saved = composedCtx.getImageData(dims.left, dims.top, dims.width, dims.height);
      } catch {
        saved = null;
      }
    }

    // Composite the frame patch onto the composed canvas.
    patchCanvas.width = dims.width;
    patchCanvas.height = dims.height;
    patchCtx.clearRect(0, 0, dims.width, dims.height);
    // Copy patch into an ImageData (avoid sharing the underlying buffer).
    const imgData = new ImageData(
      new Uint8ClampedArray(patch),
      dims.width,
      dims.height
    );
    patchCtx.putImageData(imgData, 0, 0);
    composedCtx.drawImage(patchCanvas, dims.left, dims.top);

    // Crop the composed result into the output canvas.
    outCtx.clearRect(0, 0, cw, ch);
    outCtx.drawImage(composed, cx, cy, cw, ch, 0, 0, cw, ch);

    // Encode the cropped frame.
    const rgba = outCtx.getImageData(0, 0, cw, ch).data;
    const palette = quantize(rgba, 256, { format: "rgb565" });
    const indexed = applyPalette(rgba, palette, "rgb565");

    const frameDelay = Math.max(typeof delay === "number" && delay > 0 ? delay : 100, 20);
    encoder.writeFrame(indexed, cw, ch, {
      palette,
      delay: frameDelay,
      repeat: 0,
      // Restore to background before drawing the next frame, so transparent
      // regions in animated GIFs composite correctly after cropping.
      dispose: 2,
    });

    // Apply disposal for the next frame.
    if (disposalType === 2) {
      composedCtx.clearRect(dims.left, dims.top, dims.width, dims.height);
    } else if (disposalType === 3 && saved) {
      composedCtx.putImageData(saved, dims.left, dims.top);
    }
  }

  encoder.finish();
  const bytes = encoder.bytes();
  return bytesToDataUrl(bytes, "image/gif");
}

function bytesToDataUrl(bytes: Uint8Array, mime: string): string {
  let binary = "";
  const chunkSize = 0x8000; // 32 KB chunks (avoid call-stack limits on String.fromCharCode)
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
  }
  const base64 = btoa(binary);
  return `data:${mime};base64,${base64}`;
}
