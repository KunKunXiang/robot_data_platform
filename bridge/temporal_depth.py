"""Conservative temporal postprocessing for metric depth and aligned RGB.

This is a depth estimator postprocess, not a temporal stereo neural network.
Only apparently static, locally continuous, valid depth is accumulated. RGB
motion, depth discontinuities, large innovations and time gaps reset history.
"""
from dataclasses import asdict, dataclass

import cv2
import numpy as np


@dataclass(frozen=True)
class TemporalDepthConfig:
    alpha: float = 0.25
    max_depth_change_mm: float = 60.0
    edge_threshold_mm: float = 40.0
    rgb_change_threshold: int = 12
    motion_threshold_px: float = 1.5
    motion_dilation_px: int = 9
    max_gap_s: float = 0.15
    flow_width: int = 320


class TemporalDepthFilter:
    def __init__(self, config=TemporalDepthConfig()):
        if not 0 < config.alpha <= 1:
            raise ValueError('alpha must be in (0, 1]')
        if config.motion_dilation_px < 1 or config.flow_width < 16:
            raise ValueError('invalid motion mask configuration')
        self.config = config
        self.flow = cv2.DISOpticalFlow_create(cv2.DISOPTICAL_FLOW_PRESET_ULTRAFAST)
        self.reset()

    def reset(self):
        self.history = None
        self.previous_rgb = None
        self.previous_small = None
        self.previous_time = None

    @property
    def metadata(self):
        return {'method': 'motion-gated temporal depth EMA', 'version': 1,
                'depth_unit': 'mm', 'config': asdict(self.config),
                'limitations': 'Reduces temporal noise; does not establish metric accuracy. '
                               'Conservative motion detection is imperfect in textureless regions.'}

    def update(self, depth_mm, rgb, timestamp_s):
        if depth_mm.dtype != np.uint16 or depth_mm.ndim != 2:
            raise ValueError('depth must be uint16 millimeters')
        height, width = depth_mm.shape
        if rgb.dtype != np.uint8 or rgb.shape != (height, width, 3):
            raise ValueError('RGB must be uint8 and aligned to depth dimensions')
        if not np.isfinite(timestamp_s):
            raise ValueError('timestamp must be finite')
        size = (min(width, self.config.flow_width), max(16, round(height * min(width, self.config.flow_width) / width)))
        gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
        small = cv2.resize(gray, size, interpolation=cv2.INTER_AREA)
        reset = (self.history is None or self.history.shape != depth_mm.shape or
                 timestamp_s <= self.previous_time or
                 timestamp_s - self.previous_time > self.config.max_gap_s)
        current = depth_mm.astype(np.float32)
        eligible = np.zeros(depth_mm.shape, dtype=bool)
        moving = np.zeros(depth_mm.shape, dtype=bool)
        if not reset:
            # Bidirectional flow is unnecessary here: any detected motion resets
            # history rather than trying to warp depth into moving/occluded regions.
            flow = self.flow.calc(self.previous_small, small, None)
            magnitude = cv2.magnitude(flow[:, :, 0], flow[:, :, 1]) * width / size[0]
            moving = cv2.resize(magnitude, (width, height), interpolation=cv2.INTER_LINEAR) > self.config.motion_threshold_px
            moving |= np.max(cv2.absdiff(rgb, self.previous_rgb), axis=2) > self.config.rgb_change_threshold
            moving = cv2.dilate(moving.astype(np.uint8), np.ones((self.config.motion_dilation_px,)*2, np.uint8)) > 0
            # Do not average across object boundaries or invalid-depth holes.
            local_max = cv2.dilate(current, np.ones((3, 3), np.uint8))
            local_min = cv2.erode(current, np.ones((3, 3), np.uint8))
            edge = local_max - local_min > self.config.edge_threshold_mm
            edge = cv2.dilate(edge.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
            eligible = ((depth_mm > 0) & (self.history > 0) & ~moving & ~edge &
                        (np.abs(current - self.history) <= self.config.max_depth_change_mm))
            # Respect skipped frames rather than extending the effective time constant.
            alpha = 1 - (1 - self.config.alpha) ** ((timestamp_s-self.previous_time)*30)
            current[eligible] = self.history[eligible] + alpha * (current[eligible] - self.history[eligible])
        result = np.floor(current + 0.5).astype(np.uint16)
        result[depth_mm == 0] = 0
        self.history = current
        self.previous_rgb = rgb.copy()
        self.previous_small = small
        self.previous_time = timestamp_s
        return result, {'eligible': eligible, 'moving': moving, 'reset': reset}
