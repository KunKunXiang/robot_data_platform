/** Display-only smoothing. Never writes to encoded images or depth values. */
export class PreviewColorSmoother {
  private previous: Uint8ClampedArray | null = null;
  private frame = -1;
  private width = 0;
  private height = 0;

  reset(): void {
    this.previous = null;
    this.frame = -1;
  }

  apply(pixels: Uint8ClampedArray, width: number, height: number, frame: number): void {
    const delta = frame - this.frame;
    const previous = this.previous;
    if (previous && width === this.width && height === this.height && delta === 0) {
      pixels.set(previous);
      return;
    }
    if (previous && width === this.width && height === this.height && delta > 0 && delta <= 3) {
      const alpha = 1 - Math.pow(0.75, delta);
      for (let i = 0; i < pixels.length; i += 4) {
        // Invalid black pixels and large changes update immediately.
        if (
          pixels[i] + pixels[i + 1] + pixels[i + 2] === 0 ||
          previous[i] + previous[i + 1] + previous[i + 2] === 0 ||
          Math.max(
            Math.abs(pixels[i] - previous[i]),
            Math.abs(pixels[i + 1] - previous[i + 1]),
            Math.abs(pixels[i + 2] - previous[i + 2]),
          ) > 80
        )
          continue;
        for (let c = 0; c < 3; c++) {
          pixels[i + c] = Math.round(previous[i + c] + alpha * (pixels[i + c] - previous[i + c]));
        }
      }
    }
    if (!previous || previous.length !== pixels.length) {
      this.previous = pixels.slice();
    } else {
      previous.set(pixels);
    }
    this.width = width;
    this.height = height;
    this.frame = frame;
  }
}
