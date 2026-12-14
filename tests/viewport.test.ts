import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VIEWPORT,
  freqToX,
  panViewportByRatio,
  xToFreq,
  zoomViewportAtX,
} from '../src/domain/viewport';

describe('viewport', () => {
  it('LOG 与 LIN 模式下以鼠标位置为锚点缩放后，锚点对应频率保持不变', () => {
    const plotLeft = 58;
    const plotWidth = 880;
    const anchorRatio = 0.37;
    const anchorX = plotLeft + plotWidth * anchorRatio;

    for (const scaleMode of ['LOG', 'LIN'] as const) {
      const fBefore = xToFreq(anchorX, DEFAULT_VIEWPORT, scaleMode, plotLeft, plotWidth);
      const zoomedIn = zoomViewportAtX(DEFAULT_VIEWPORT, scaleMode, anchorRatio, 0.5);
      const fAfter = xToFreq(anchorX, zoomedIn, scaleMode, plotLeft, plotWidth);
      const xAfter = freqToX(fBefore, zoomedIn, scaleMode, plotLeft, plotWidth);

      expect(zoomedIn.fMaxHz - zoomedIn.fMinHz).toBeLessThan(
        DEFAULT_VIEWPORT.fMaxHz - DEFAULT_VIEWPORT.fMinHz,
      );
      expect(fAfter).toBeCloseTo(fBefore, 4);
      expect(xAfter).toBeCloseTo(anchorX, 6);
    }
  });

  it('缩放后平移可移动视窗且不超出 150 kHz ~ 30 MHz 边界', () => {
    const zoomed = zoomViewportAtX(DEFAULT_VIEWPORT, 'LOG', 0.5, 0.4);
    const pannedLeft = panViewportByRatio(zoomed, 'LOG', 0.25);
    expect(pannedLeft.fMinHz).toBeLessThan(zoomed.fMinHz);
    expect(pannedLeft.fMinHz).toBeGreaterThanOrEqual(DEFAULT_VIEWPORT.fMinHz);

    const pannedFarRight = panViewportByRatio(zoomed, 'LOG', -5);
    expect(pannedFarRight.fMaxHz).toBeCloseTo(DEFAULT_VIEWPORT.fMaxHz, 4);
  });
});
