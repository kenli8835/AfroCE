import { expect, it } from 'vitest';
import { renderBaseCanvas } from '../src/canvas/waveformRenderer';
import type { MarkerRecord } from '../src/domain/types';
import { dbToY, getPlotBox } from '../src/domain/viewport';

it('draws live PK and final QP in the same amplitude basis', () => {
  const labels = new Map<string, number>();
  const ctx = new Proxy({
    fillText(text: string, _x: number, y: number) { labels.set(text, y); },
  }, {
    get: (target, key) => Reflect.get(target, key) ?? (() => undefined),
  }) as unknown as CanvasRenderingContext2D;
  const pk: MarkerRecord = {
    id: 'pk', detector: 'PK', rawIndex: 0, freqHz: 1_378_500, rawDb: 30.64, factorDb: 10,
    readingDb: 40.64, limitDb: 56, limitSlot: 'A', marginDb: 15.36, pass: true, pickMode: 'nearest',
  };
  const qp: MarkerRecord = {
    ...pk, id: 'qp', detector: 'QP', freqHz: 1_398_900, rawDb: 25.66,
    readingDb: 35.66, marginDb: 20.34, finalQp: true, pickMode: 'archive',
  };
  const width = 900, height = 450;
  const plot = getPlotBox(width, height);
  const viewport = { fMinHz: 1e6, fMaxHz: 2e6, yMinDb: -20, yMaxDb: 80 };
  const empty = new Float64Array();
  const expectedY = (db: number) => dbToY(db, viewport, plot.top, plot.height) - 9;
  for (const useRawMarkerValues of [true, false]) {
    renderBaseCanvas(ctx, width, height, 1, {
      dataset: { length: 0, freqHz: empty, pk: empty, qp: empty, avg: empty },
      viewport, scaleMode: 'LIN', receivedCount: 0,
      visibility: { pk: false, avg: false, qp: false, limitA: false, limitB: false },
      limitSpec: { id: '', name: '', labelA: '', labelB: '', segments: [] },
      markers: [pk, qp], selectedMarkerId: null, useRawMarkerValues,
    });
    expect(labels.get('M1')).toBeCloseTo(expectedY(useRawMarkerValues ? 30.64 : 40.64));
    expect(labels.get('M2')).toBeCloseTo(expectedY(useRawMarkerValues ? 25.66 : 35.66));
    expect(labels.get('M2')).toBeGreaterThan(labels.get('M1')!);
  }
});
