"""Offline rectified stereo depth; lossless metric PNG storage for LeRobot.

CameraInfo K/D describe raw pixels. R/P describe rectification, with P's
translation in meters as required by ROS. Depth is rectified-left optical Z.
"""

from __future__ import annotations

import json
from pathlib import Path

import cv2
import numpy as np


class StereoDepth:
    def __init__(self, calibration: Path, width: int, height: int,
                 min_depth_m: float = 0.2, max_depth_m: float = 20.0,
                 backend: str = "ffs", ffs_config: dict | None = None,
                 inference_width: int | None = None, inference_height: int | None = None):
        self.ffs = None
        self.backend = backend
        self.calibration = json.loads(calibration.read_text(encoding="utf-8"))
        if self.calibration.get("translation_unit") != "meters":
            raise ValueError("Calibration must explicitly declare translation_unit='meters'")
        if not 0 < min_depth_m < max_depth_m <= 65.535:
            raise ValueError("Depth range must satisfy 0 < min < max <= 65.535 meters")
        self.min_depth_m, self.max_depth_m = min_depth_m, max_depth_m
        self.output_size = (width, height)
        self.inference_size = (inference_width or width, inference_height or height)
        self.maps = []
        self.projections = []
        self.source_sizes = []
        for side in ("left", "right"):
            info = self.calibration[side]
            if info["distortion_model"] not in ("plumb_bob", "rational_polynomial"):
                raise ValueError(f"Unsupported {side} distortion model")
            source_w, source_h = int(info["width"]), int(info["height"])
            self.source_sizes.append((source_w, source_h))
            scale = np.diag([width / source_w, height / source_h, 1.0])
            k = scale @ np.asarray(info["k"], dtype=np.float64).reshape(3, 3)
            r = np.asarray(info["r"], dtype=np.float64).reshape(3, 3)
            p = scale @ np.asarray(info["p"], dtype=np.float64).reshape(3, 4)
            d = np.asarray(info["d"], dtype=np.float64)
            if not all(np.isfinite(a).all() for a in (k, r, p, d)):
                raise ValueError(f"Non-finite {side} calibration")
            if min(k[0, 0], k[1, 1], p[0, 0], p[1, 1]) <= 0:
                raise ValueError(f"Invalid {side} camera focal lengths")
            if not np.allclose(r @ r.T, np.eye(3), atol=1e-5) or np.linalg.det(r) < 0:
                raise ValueError(f"Invalid {side} rectification rotation")
            self.maps.append(cv2.initUndistortRectifyMap(k, d, r, p[:, :3],
                                                        (width, height), cv2.CV_32FC1))
            self.projections.append(p)
        pl, pr = self.projections
        self.baseline_m = float(pl[0, 3] / pl[0, 0] - pr[0, 3] / pr[0, 0])
        if self.baseline_m <= 0 or self.baseline_m > 2:
            raise ValueError("Missing/invalid horizontal stereo baseline in CameraInfo.P; "
                             "export a calibrated bag or supply --calibration")
        if not np.allclose(pl[1, :], pr[1, :], atol=1e-4) or not np.isclose(pl[0, 0], pr[0, 0]):
            raise ValueError("CameraInfo.P does not describe a horizontal rectified stereo pair")
        # Recompute rectification at the FFS input size, exactly as Orin's
        # StereoDepthPreview._setup_rectification does. Scaling a full-size P
        # is not identical to stereoRectify(alpha=0) at the network resolution.
        left_info, right_info = [self.calibration[s] for s in ("left", "right")]
        rl, rr = [np.asarray(c["r"], np.float64).reshape(3, 3) for c in (left_info, right_info)]
        rotation_lr = rr.T @ rl
        translation_lr = rr.T @ np.asarray([-self.baseline_m, 0., 0.])
        native_k = []
        for c in (left_info, right_info):
            scale = np.diag([self.inference_size[0]/c["width"], self.inference_size[1]/c["height"], 1.])
            native_k.append(scale @ np.asarray(c["k"], np.float64).reshape(3, 3))
        rotations = cv2.stereoRectify(native_k[0], np.asarray(left_info["d"]),
                                    native_k[1], np.asarray(right_info["d"]),
                                    self.inference_size, rotation_lr, translation_lr,
                                    flags=cv2.CALIB_ZERO_DISPARITY, alpha=0.)
        self.inference_maps = [cv2.initUndistortRectifyMap(k, np.asarray(c["d"]), r, p,
                                                        self.inference_size, cv2.CV_16SC2)
                               for k, c, r, p in zip(native_k, (left_info, right_info),
                                                     rotations[:2], rotations[2:4])]
        self.inference_projections = rotations[2:4]
        low_pl, low_pr = self.inference_projections
        self.fx = float(low_pl[0, 0])
        self.cx_offset = float(low_pl[0, 2] - low_pr[0, 2])
        if not np.allclose(rotations[0], rl, atol=1e-5):
            raise ValueError("Output and FFS rectification rotations disagree")
        # Map high-resolution rectified pixels into the native depth grid.
        # This preserves the projection centers rather than blindly resizing.
        x_low = (np.arange(width, dtype=np.float32)-pl[0, 2])*low_pl[0, 0]/pl[0, 0]+low_pl[0, 2]
        y_low = (np.arange(height, dtype=np.float32)-pl[1, 2])*low_pl[1, 1]/pl[1, 1]+low_pl[1, 2]
        self.depth_output_maps = np.meshgrid(x_low.astype(np.float32), y_low.astype(np.float32))
        num_disp = min(128, ((self.inference_size[0] // 3) // 16) * 16)
        if num_disp < 16:
            raise ValueError("Depth output width must be at least 48 pixels")
        settings = dict(numDisparities=num_disp, blockSize=5, P1=8*25, P2=32*25,
                        disp12MaxDiff=1, preFilterCap=31, uniquenessRatio=10,
                        speckleWindowSize=100, speckleRange=2,
                        mode=cv2.STEREO_SGBM_MODE_SGBM_3WAY)
        if backend == "ffs":
            from ffs_backend import FfsDisparity
            self.ffs = FfsDisparity(**(ffs_config or {}))
            self.algorithm_metadata = self.ffs.metadata
        elif backend == "sgbm":
            self.matcher = cv2.StereoSGBM_create(minDisparity=0, **settings)
            self.right_matcher = cv2.StereoSGBM_create(minDisparity=-num_disp, **settings)
            self.algorithm_metadata = {"backend": "sgbm", "algorithm": "OpenCV StereoSGBM with left-right consistency check"}
        else:
            raise ValueError(f"Unsupported depth backend: {backend}")
        self.num_disp = num_disp
        self.x, self.y = np.meshgrid(np.arange(self.inference_size[0]), np.arange(self.inference_size[1]))

    def compute(self, left: np.ndarray, right: np.ndarray):
        rectified = [cv2.remap(im, *maps, cv2.INTER_LINEAR)
                     for im, maps in zip((left, right), self.maps)]
        native_rectified = [cv2.remap(cv2.resize(im, self.inference_size, interpolation=cv2.INTER_AREA),
                                     *maps, cv2.INTER_LINEAR)
                            for im, maps in zip((left, right), self.inference_maps)]
        if self.ffs is not None:
            disparity = self.ffs.disparity(*native_rectified)
        else:
            gl, gr = [cv2.cvtColor(im, cv2.COLOR_RGB2GRAY) for im in native_rectified]
            disparity = self.matcher.compute(gl, gr).astype(np.float32) / 16.0
            reverse = self.right_matcher.compute(gr, gl).astype(np.float32) / 16.0
        xr = np.rint(self.x - disparity).astype(np.int32)
        valid = np.isfinite(disparity) & (disparity > 0.1)
        if self.ffs is None:
            valid &= (xr >= 0) & (xr < self.inference_size[0])
            reverse_sample = reverse[self.y, np.clip(xr, 0, self.inference_size[0]-1)]
            valid &= (reverse_sample > -self.num_disp) & (reverse_sample < 0)
            valid &= np.abs(disparity + reverse_sample) <= 1.5
        denom = disparity - self.cx_offset
        depth = np.zeros(disparity.shape, dtype=np.float32)
        np.divide(self.fx * self.baseline_m, denom, out=depth, where=denom > 0)
        valid &= np.isfinite(depth) & (depth >= self.min_depth_m) & (depth <= self.max_depth_m)
        depth[~valid] = 0
        depth_mm = np.rint(depth * 1000).astype(np.uint16)
        self.last_native_depth_mm = depth_mm
        if self.output_size != self.inference_size:
            output_depth = cv2.remap(depth_mm, *self.depth_output_maps, cv2.INTER_NEAREST,
                                     borderMode=cv2.BORDER_CONSTANT, borderValue=0)
        else:
            output_depth = depth_mm
        preview = cv2.applyColorMap(
            np.clip((self.max_depth_m-depth) / (self.max_depth_m-self.min_depth_m) * 255,
                    0, 255).astype(np.uint8), cv2.COLORMAP_TURBO)
        preview[~valid] = 0
        return rectified[0], rectified[1], output_depth, cv2.cvtColor(preview, cv2.COLOR_BGR2RGB)

    def close(self):
        if self.ffs is not None:
            self.ffs.close()


def load_depth_m(dataset_root: str | Path, frame_index: int) -> np.ndarray:
    """Load a metric depth frame; zero denotes unavailable/invalid depth."""
    path = Path(dataset_root) / "depth/left" / f"frame_{frame_index:06d}.png"
    data = cv2.imread(str(path), cv2.IMREAD_UNCHANGED)
    if data is None or data.dtype != np.uint16 or data.ndim != 2:
        raise ValueError(f"Missing or invalid uint16 depth PNG: {path}")
    return data.astype(np.float32) / 1000.0
