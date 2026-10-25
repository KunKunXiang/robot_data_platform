import { describe, expect, it } from 'vitest';
import { buildAggregatePreparedData, toPlotSeries, type ChartDataCore } from '../src/react/components/panels/ChartPanel/chartPanelModel';

describe('chart missing samples', () => {
  it('turns missing and non-finite samples into gaps, preserving real zero and source values', () => {
    const source = Float64Array.from([NaN, -.5, 0, Infinity, -Infinity, .8, NaN]);
    expect(toPlotSeries(source)).toEqual([null, -.5, 0, null, null, .8, null]);
    expect(Number.isNaN(source[0])).toBe(true);
    const finite = Float64Array.from([-.2, 0, .3]);
    expect(toPlotSeries(finite)).toBe(finite);
    expect(toPlotSeries(Float64Array.from([NaN, Infinity]))).toEqual([null, null]);
  });

  it('passes valid action and state ranges to uPlot when an action episode starts before its first command', () => {
    const state = Float64Array.from([-.25, -.2, -.1]);
    const core: ChartDataCore = {
      dimensions: [
        { id: 'action::0', featureKey: 'action', dimIndex: 0, jointName: 'shoulder_pan', kind: 'action' },
        { id: 'observation.state::0', featureKey: 'observation.state', dimIndex: 0, jointName: 'shoulder_pan', kind: 'state' },
      ],
      allJointNames: ['shoulder_pan'], jointColorMap: { shoulder_pan: '#2563eb' },
      simplifiedTimestamps: Float64Array.from([0, .1, .2]), originalTimestamps: [0, .1, .2], stride: 1,
      samplingMeta: { originalPoints: 3, displayedPoints: 3, stride: 1, simplified: false },
      seriesData: { 'action::0': Float64Array.from([NaN, -.22, 0]), 'observation.state::0': state },
      seriesIdsByJoint: { shoulder_pan: ['action::0', 'observation.state::0'] },
    };
    for (const showState of [true, false]) {
      const result = buildAggregatePreparedData(core, {
        selectedSeriesIds: new Set(['action::0', 'observation.state::0']), showAction: true, showState,
        getStrokeColor: (_, color) => color, stateLabel: 'state', actionLabel: 'action',
      });
      expect(result.data[1]).toEqual([null, -.22, 0]);
      expect(result.configs[1].spanGaps).toBe(false);
      const visible = result.data.slice(1).flatMap(values => Array.from(values!)).filter((v): v is number => v != null);
      expect(Math.min(...visible)).toBeCloseTo(showState ? -.25 : -.22);
      expect(Math.max(...visible)).toBe(0);
      if (showState) expect(result.data[2]).toBe(state);
    }
  });
});
