import { describe, expect, it } from 'vitest';
import { PreviewColorSmoother } from '../src/platform/utils/previewColorSmoother';

const pixel = (r: number, g = 100, b = 100) => Uint8ClampedArray.of(r, g, b, 255);

describe('display-only depth preview smoothing', () => {
  it('reduces small fluctuations, while repeated requests keep the displayed color', () => {
    const smoother = new PreviewColorSmoother();
    smoother.apply(pixel(100), 1, 1, 0);
    const next = pixel(140);
    smoother.apply(next, 1, 1, 1);
    expect([...next]).toEqual([110, 100, 100, 255]);
    const repeated = pixel(140);
    smoother.apply(repeated, 1, 1, 1);
    expect([...repeated]).toEqual([...next]);
  });

  it('updates large color changes and invalid pixels immediately', () => {
    const smoother = new PreviewColorSmoother();
    smoother.apply(pixel(100), 1, 1, 0);
    const moving = pixel(240);
    smoother.apply(moving, 1, 1, 1);
    expect(moving[0]).toBe(240);
    const invalid = pixel(0, 0, 0);
    smoother.apply(invalid, 1, 1, 2);
    expect([...invalid]).toEqual([0, 0, 0, 255]);
    const valid = pixel(20, 20, 20);
    smoother.apply(valid, 1, 1, 3);
    expect([...valid]).toEqual([20, 20, 20, 255]);
  });

  it('does not carry old colors across seeks, resets or changes in dimensions', () => {
    const smoother = new PreviewColorSmoother();
    smoother.apply(pixel(100), 1, 1, 0);
    const seek = pixel(140);
    smoother.apply(seek, 1, 1, 30);
    expect(seek[0]).toBe(140);
    const back = pixel(120);
    smoother.apply(back, 1, 1, 5);
    expect(back[0]).toBe(120);
    smoother.reset();
    const reset = pixel(150);
    smoother.apply(reset, 1, 1, 6);
    expect(reset[0]).toBe(150);
    const resized = Uint8ClampedArray.of(...pixel(170), ...pixel(170));
    smoother.apply(resized, 2, 1, 7);
    expect(resized[0]).toBe(170);
  });
});
