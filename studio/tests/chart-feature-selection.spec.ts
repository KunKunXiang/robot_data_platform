import { describe, expect, it } from 'vitest';
import { getChartSeriesKind, getDefaultChartFeatureKeys, getDefaultChartSeriesIds } from '@/core';
import type { LeRobotInfo } from '@/core';

const info = {
  features: {
    'observation.left_arm': { dtype: 'float32', shape: [7], names: null },
    'observation.right_arm': { dtype: 'int64', shape: [7], names: null },
    'action.left_arm': { dtype: 'float32', shape: [7], names: null },
    'misc.scalar': { dtype: 'float64', shape: [1], names: null },
    'observation.image': { dtype: 'image', shape: [1], names: null },
    task: { dtype: 'string', shape: [1], names: null },
    timestamp: { dtype: 'float32', shape: [1], names: null },
  },
} as LeRobotInfo;

describe('chart feature selection', () => {
  it('leaves time series unchecked without hiding them from available dimensions', () => {
    const dimensions = [
      {
        id: 'state',
        featureKey: 'observation.state',
        jointName: 'joint1',
        dimIndex: 0,
        kind: 'state' as const,
      },
      {
        id: 'time',
        featureKey: 'observation.source_time',
        jointName: 'seconds_from_episode_start',
        dimIndex: 0,
        kind: 'state' as const,
      },
      {
        id: 'named-time',
        featureKey: 'observation.extra',
        jointName: 'time',
        dimIndex: 0,
        kind: 'state' as const,
      },
    ];
    expect(getDefaultChartSeriesIds(dimensions)).toEqual(['state']);
    expect(dimensions).toHaveLength(3);
  });

  it('defaults to numeric observation/action feature keys only', () => {
    expect(getDefaultChartFeatureKeys(info)).toEqual([
      'observation.left_arm',
      'observation.right_arm',
      'action.left_arm',
    ]);
  });

  it('prefers an explicit feature key when provided', () => {
    expect(getDefaultChartFeatureKeys(info, 'action.left_arm')).toEqual(['action.left_arm']);
  });

  it('classifies feature keys by prefix for state/action rendering', () => {
    expect(getChartSeriesKind('action.left_arm')).toBe('action');
    expect(getChartSeriesKind('action')).toBe('action');
    expect(getChartSeriesKind('observation.left_arm')).toBe('state');
    expect(getChartSeriesKind('misc.scalar')).toBe('state');
  });
});
