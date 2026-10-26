import { describe, expect, it } from 'vitest';
import {
  decodeGrayscale16Png,
  isGrayscale16Png,
  renderPngDepthPreview,
  colorizeUint16Depth,
  getDepthPreviewRange,
} from '@/core';
const fixtures = [
  'iVBORw0KGgoAAAANSUhEUgAAAAMAAAAEEAAAAAA+1gaYAAAAEUlEQVR4nGNgYGBgZPgPxCyM/4HUFw9e2bkAAAARSURBVKY9rHcYGFKYW7h3AABTvgdHzQxmxAAAAABJRU5ErkJggg==',
  'iVBORw0KGgoAAAANSUhEUgAAAAMAAAAEEAAAAAA+1gaYAAAAEUlEQVR4nGNkYGBgZPjHyMjAzPgbSGbPD/wAAAASSURBVH1hPMGswMiQwqzAYQIATFIFpgZj1Q0AAAAASUVORK5CYII=',
  'iVBORw0KGgoAAAANSUhEUgAAAAMAAAAEEAAAAAA+1gaYAAAAEklEQVR4nGNiYGBgZPjPxMjAwvCfgYm6Bo9BAAAAE0lEQVThy7/dbHeZ/hcwnmC7AwBXKgi3TG4DuAAAAABJRU5ErkJggg==',
  'iVBORw0KGgoAAAANSUhEUgAAAAMAAAAEEAAAAAA+1gaYAAAAEklEQVR4nGNmYGBgZPjPzMjAwvi3npnAmNDaAAAAEklEQVTxC4NT639mhldMX9g5AFDgBzm5EE0jAAAAAElFTkSuQmCC',
  'iVBORw0KGgoAAAANSUhEUgAAAAMAAAAEEAAAAAA+1gaYAAAAEklEQVR4nGNhYGBgZPjHwsjAzPCbgYVnQxQxAAAAE0lEQVThy78TbHdZ/hcwKbD9AQBV/Ag/g+3qugAAAABJRU5ErkJggg==',
];
const expected = [0, 1, 255, 256, 1025, 65535, 500, 700, 1500, 100, 900, 3000];
const bytes = (encoded: string) => Uint8Array.from(Buffer.from(encoded, 'base64'));

describe('lossless uint16 PNG depth preview', () => {
  it('shows nearby depth in warm colors and farther depth in cool colors', () => {
    const pixels = Uint16Array.of(0, 400, 600, 850, 1200);
    const preview = colorizeUint16Depth(pixels, 5, 1, [600, 850]);
    const color = (i: number) => [...preview.rgba.slice(i * 4, i * 4 + 3)];
    expect(color(0)).toEqual([0, 0, 0]);
    const near = color(2);
    const far = color(3);
    expect(near[0]).toBeGreaterThan(near[2]);
    expect(far[2]).toBeGreaterThan(far[0]);
    expect(color(1)).toEqual(near);
    expect(color(4)).toEqual(far);
    expect([...pixels]).toEqual([0, 400, 600, 850, 1200]);
  });

  it.each([0, 1, 2, 3, 4])(
    'preserves full uint16 values with PNG row filter %i and split IDAT chunks',
    (filter) => {
      const encoded = bytes(fixtures[filter]);
      expect(isGrayscale16Png(encoded)).toBe(true);
      const decoded = decodeGrayscale16Png(encoded);
      expect(decoded.width).toBe(3);
      expect(decoded.height).toBe(4);
      expect([...decoded.pixels]).toEqual(expected);
    },
  );

  it('renders fixed 0.1–1.5 m colors without changing millimeter pixels', () => {
    const encoded = bytes(fixtures[4]);
    const source = encoded.slice();
    const preview = renderPngDepthPreview(encoded, [100, 1500]);
    expect([...preview.rgba.slice(0, 4)]).toEqual([0, 0, 0, 255]);
    const pixel = (i: number) => [...preview.rgba.slice(i * 4, i * 4 + 3)];
    expect(pixel(7)).not.toEqual(pixel(9));
    expect(Math.max(...pixel(7))).toBeGreaterThan(100);
    expect(pixel(8)).toEqual(pixel(11)); // Farther values saturate display, remain valid source values.
    expect([...encoded]).toEqual([...source]);
    expect([...decodeGrayscale16Png(encoded).pixels]).toEqual(expected);
  });

  it('leaves ordinary PNGs outside the depth decoding path', () => {
    const gray8 = bytes(fixtures[0]);
    gray8[24] = 8;
    const rgb16 = bytes(fixtures[0]);
    rgb16[25] = 2;
    expect(isGrayscale16Png(gray8)).toBe(false);
    expect(isGrayscale16Png(rgb16)).toBe(false);
    expect(() => decodeGrayscale16Png(gray8)).toThrow('16-bit grayscale');
  });

  it('rejects truncated payloads, unsupported interlace and invalid display ranges', () => {
    expect(() => decodeGrayscale16Png(bytes(fixtures[0]).slice(0, 50))).toThrow();
    const interlaced = bytes(fixtures[0]);
    interlaced[28] = 1;
    expect(() => decodeGrayscale16Png(interlaced)).toThrow('interlace');
    expect(() => colorizeUint16Depth(Uint16Array.of(100), 1, 1, [1500, 100])).toThrow('range');
  });

  it('uses per-dataset meter ranges without changing other dataset defaults', () => {
    expect(
      getDepthPreviewRange({
        dtype: 'image',
        info: { is_depth_map: true, depth_unit: 'mm', preview_range_m: [0.1, 1.5] },
      }),
    ).toEqual([100, 1500]);
    expect(getDepthPreviewRange({ dtype: 'image', info: { is_depth_map: true } })).toBeUndefined();
    expect(
      getDepthPreviewRange({ dtype: 'image', info: { preview_range_m: [0.1, 1.5] } }),
    ).toBeUndefined();
    expect(
      getDepthPreviewRange({ dtype: 'depth', info: { preview_range_m: [2, 1] } }),
    ).toBeUndefined();
  });
});
