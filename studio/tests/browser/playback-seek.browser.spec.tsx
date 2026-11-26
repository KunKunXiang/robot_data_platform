import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FrameData, LeRobotInfo } from '@/core';
import type { LeRobotDataLoader } from '@/platform';
import { VideoPanel } from '@/components/panels/VideoPanel/VideoPanel';
import { PlaybackProgressSlider } from '@/components/Playback/PlaybackProgressSlider';
import {
  LeRobotDataContext,
  LeRobotSelectionContext,
  type FrameIndexSubscriber,
  type LeRobotDataContextType,
  type LeRobotSelectionContextType,
  type PlaybackStateSubscriber,
} from '@/contexts/LeRobotContext';
import { I18nProvider } from '@/i18n/core';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const startedAt = performance.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) resolve();
      else if (performance.now() - startedAt > timeoutMs) reject(new Error('waitFor timeout'));
      else requestAnimationFrame(tick);
    };
    tick();
  });
}

describe('browser: seeking during video playback', () => {
  let host: HTMLDivElement;
  let root: Root;
  let frameSubscriber: FrameIndexSubscriber | null;
  let playbackStateSubscriber: PlaybackStateSubscriber | null;
  let syncFrameIndex: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    host = document.createElement('div');
    host.style.width = '640px';
    host.style.height = '360px';
    document.body.appendChild(host);
    root = createRoot(host);
    frameSubscriber = null;
    playbackStateSubscriber = null;
    syncFrameIndex = vi.fn();

    vi.spyOn(HTMLMediaElement.prototype, 'src', 'set').mockImplementation(() => undefined);
    vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => undefined);
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(function () {
      const video = this as HTMLVideoElement;
      Object.defineProperties(video, {
        duration: { configurable: true, value: 20 },
        readyState: { configurable: true, value: 4 },
        videoWidth: { configurable: true, value: 640 },
        videoHeight: { configurable: true, value: 360 },
      });
      queueMicrotask(() => {
        video.dispatchEvent(new Event('loadedmetadata'));
        video.dispatchEvent(new Event('canplay'));
      });
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function () {
      Object.defineProperty(this, 'paused', { configurable: true, value: false });
      return Promise.resolve();
    });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function () {
      Object.defineProperty(this, 'paused', { configurable: true, value: true });
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('seeks to the requested frame instead of snapping back to the video position', async () => {
    const info: LeRobotInfo = {
      codebase_version: 'v3.0',
      chunks_size: 1,
      splits: { train: 'train' },
      robot_type: 'test',
      total_episodes: 1,
      total_frames: 300,
      total_tasks: 1,
      fps: 30,
      data_path: 'data.parquet',
      video_path: 'video.mp4',
      features: {
        camera: { dtype: 'video', shape: [360, 640, 3], names: null },
      },
    };
    const dataLoader = {
      getEpisodeVideoPath: () => ({ path: 'episode.mp4', fromSec: 10, toSec: 20 }),
      getFileUrl: async () => 'blob:playback-seek-test',
    } as unknown as LeRobotDataLoader;
    const dataValue = {
      info,
      dataLoader,
      subscribeFrameIndex: (callback: FrameIndexSubscriber) => {
        frameSubscriber = callback;
        return () => {
          frameSubscriber = null;
        };
      },
      subscribePlaybackState: (callback: PlaybackStateSubscriber) => {
        playbackStateSubscriber = callback;
        return () => {
          playbackStateSubscriber = null;
        };
      },
      syncFrameIndex,
    } as unknown as LeRobotDataContextType;
    const selectionValue = { selectedEpisodeIndex: 0 } as LeRobotSelectionContextType;
    const currentFrames: FrameData[] = Array.from({ length: 300 }, (_, frame_index) => ({
      frame_index,
      timestamp: frame_index / 30,
    }));
    let currentFrame = 150;

    await act(async () => {
      root.render(
        <I18nProvider forcedLanguage="en">
          <LeRobotDataContext.Provider value={dataValue}>
            <LeRobotSelectionContext.Provider value={selectionValue}>
              <VideoPanel params={{ featureKey: 'camera' }} />
              <PlaybackProgressSlider
                currentFrames={currentFrames}
                fps={30}
                totalFrames={300}
                totalTime={10}
                initialFrameIndex={currentFrame}
                isDisabled={false}
                setFrameIndex={(index) => {
                  currentFrame = index;
                  frameSubscriber?.(index, 'seek');
                }}
                getFrameIndex={() => currentFrame}
                subscribeFrameIndex={() => () => undefined}
              />
            </LeRobotSelectionContext.Provider>
          </LeRobotDataContext.Provider>
        </I18nProvider>,
      );
    });

    await waitFor(() => host.querySelector('video')?.style.display === 'block');
    const video = host.querySelector<HTMLVideoElement>('video')!;
    await act(async () => {
      playbackStateSubscriber?.({ isPlaying: true, speed: 1 });
    });

    video.currentTime = 15;
    const slider = host.querySelector<HTMLElement>('[role="slider"]')!;
    const sliderRect = slider.getBoundingClientRect();
    await act(async () => {
      slider.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          pointerId: 1,
          clientX: sliderRect.left + sliderRect.width * 0.25,
        }),
      );
      window.dispatchEvent(
        new PointerEvent('pointermove', { pointerId: 1, clientX: sliderRect.left }),
      );
      window.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1 }));
    });

    expect(currentFrame).toBe(0);
    expect(video.currentTime).toBe(10);
    expect(syncFrameIndex).not.toHaveBeenCalled();

    video.currentTime = 15;
    await act(async () => {
      frameSubscriber?.(0, 'playback');
    });

    expect(syncFrameIndex).toHaveBeenCalledWith(150);
  });
});
