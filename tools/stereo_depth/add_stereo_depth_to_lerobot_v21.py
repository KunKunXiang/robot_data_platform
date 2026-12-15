#!/usr/bin/env python3
"""Add Fast-FoundationStereo metric depth to an existing LeRobot v2.1 dataset.

Reads stereo video streams from an existing v2.1 dataset, rectifies both views
using a calibrated stereo model, infers metric depth (uint16 millimeters) via
Fast-FoundationStereo, and writes a new LeRobot v2.1 dataset containing:
  - Rectified left/right camera videos (pixel-aligned with depth on left view)
  - Unchanged extra camera videos (e.g. camera3, camera4)
  - observation.images.depth: lossless uint16 millimeter PNG bytes in parquet
  - observation.images.depth_preview: Turbo colormap H.264 preview video
  - Updated meta/{info.json,episodes.jsonl,episodes_stats.jsonl,tasks.jsonl,
                  calibration.json,depth.json}
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import time
from pathlib import Path

import cv2
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

sys.path.insert(0, str(Path(__file__).resolve().parent))
from ffs_backend import FfsDisparity


class RectifiedFfsDepth:
    """Stereo rectification with configurable alpha + Fast-FoundationStereo metric depth."""

    def __init__(
        self,
        calibration_path: Path,
        width: int,
        height: int,
        alpha: float = 0.40,
        cx_shift: float = 0.0,
        min_depth_m: float = 0.1,
        max_depth_m: float = 3.0,
        ffs_config: dict | None = None,
        inference_width: int | None = None,
        inference_height: int | None = None,
    ):
        self.calibration = json.loads(calibration_path.read_text(encoding="utf-8"))
        if self.calibration.get("translation_unit") != "meters":
            raise ValueError("Calibration must declare translation_unit='meters'")
        self.output_size = (width, height)
        self.inference_size = (inference_width or width, inference_height or height)
        self.alpha = float(alpha)
        self.cx_shift = float(cx_shift)
        self.min_depth_m = float(min_depth_m)
        self.max_depth_m = float(max_depth_m)

        left_info, right_info = self.calibration["left"], self.calibration["right"]
        rl = np.asarray(left_info["r"], dtype=np.float64).reshape(3, 3)
        rr = np.asarray(right_info["r"], dtype=np.float64).reshape(3, 3)
        pl_raw = np.asarray(left_info["p"], dtype=np.float64).reshape(3, 4)
        pr_raw = np.asarray(right_info["p"], dtype=np.float64).reshape(3, 4)
        self.baseline_m = float(pl_raw[0, 3] / pl_raw[0, 0] - pr_raw[0, 3] / pr_raw[0, 0])
        if self.baseline_m <= 0 or self.baseline_m > 2.0:
            raise ValueError(f"Invalid stereo baseline: {self.baseline_m}")

        rotation_lr = rr.T @ rl
        translation_lr = rr.T @ np.asarray([-self.baseline_m, 0.0, 0.0])

        def scaled_k(info, tw, th):
            s = np.diag([tw / float(info["width"]), th / float(info["height"]), 1.0])
            return s @ np.asarray(info["k"], dtype=np.float64).reshape(3, 3)

        kl_out = scaled_k(left_info, width, height)
        kr_out = scaled_k(right_info, width, height)
        dl = np.asarray(left_info["d"], dtype=np.float64)
        dr = np.asarray(right_info["d"], dtype=np.float64)
        r1_o, r2_o, p1_o, p2_o, _, _, _ = cv2.stereoRectify(
            kl_out, dl, kr_out, dr, (width, height),
            rotation_lr, translation_lr, flags=cv2.CALIB_ZERO_DISPARITY, alpha=self.alpha,
        )
        p1_o[0, 2] -= self.cx_shift
        p2_o[0, 2] -= self.cx_shift
        self.projections = [p1_o, p2_o]
        self.maps = [
            cv2.initUndistortRectifyMap(kl_out, dl, r1_o, p1_o, (width, height), cv2.CV_32FC1),
            cv2.initUndistortRectifyMap(kr_out, dr, r2_o, p2_o, (width, height), cv2.CV_32FC1),
        ]
        self.valid_fov = (
            (self.maps[0][0] >= 0) & (self.maps[0][0] <= width - 1)
            & (self.maps[0][1] >= 0) & (self.maps[0][1] <= height - 1)
        )

        iw, ih = self.inference_size
        if (iw, ih) == (width, height):
            self.inference_maps = self.maps
            self.fx = float(p1_o[0, 0])
            self.cx_offset = float(p1_o[0, 2] - p2_o[0, 2])
            self.depth_output_maps = None
        else:
            kl_i = scaled_k(left_info, iw, ih)
            kr_i = scaled_k(right_info, iw, ih)
            r1_i, r2_i, p1_i, p2_i, _, _, _ = cv2.stereoRectify(
                kl_i, dl, kr_i, dr, (iw, ih),
                rotation_lr, translation_lr, flags=cv2.CALIB_ZERO_DISPARITY, alpha=self.alpha,
            )
            shift_i = self.cx_shift * (iw / float(width))
            p1_i[0, 2] -= shift_i
            p2_i[0, 2] -= shift_i
            self.inference_maps = [
                cv2.initUndistortRectifyMap(kl_i, dl, r1_i, p1_i, (iw, ih), cv2.CV_16SC2),
                cv2.initUndistortRectifyMap(kr_i, dr, r2_i, p2_i, (iw, ih), cv2.CV_16SC2),
            ]
            self.fx = float(p1_i[0, 0])
            self.cx_offset = float(p1_i[0, 2] - p2_i[0, 2])
            x_low = (np.arange(width, dtype=np.float32) - p1_o[0, 2]) * p1_i[0, 0] / p1_o[0, 0] + p1_i[0, 2]
            y_low = (np.arange(height, dtype=np.float32) - p1_o[1, 2]) * p1_i[1, 1] / p1_o[1, 1] + p1_i[1, 2]
            self.depth_output_maps = np.meshgrid(x_low.astype(np.float32), y_low.astype(np.float32))

        self.ffs = FfsDisparity(**(ffs_config or {}))
        self.algorithm_metadata = dict(self.ffs.metadata)

    def compute(self, left: np.ndarray, right: np.ndarray):
        rect_l = cv2.remap(left, *self.maps[0], cv2.INTER_LINEAR)
        rect_r = cv2.remap(right, *self.maps[1], cv2.INTER_LINEAR)
        if self.depth_output_maps is None:
            disp = self.ffs.disparity(rect_l, rect_r)
        else:
            in_l = cv2.remap(cv2.resize(left, self.inference_size, interpolation=cv2.INTER_AREA), *self.inference_maps[0], cv2.INTER_LINEAR)
            in_r = cv2.remap(cv2.resize(right, self.inference_size, interpolation=cv2.INTER_AREA), *self.inference_maps[1], cv2.INTER_LINEAR)
            disp = self.ffs.disparity(in_l, in_r)
        denom = disp - self.cx_offset
        depth = np.zeros(disp.shape, dtype=np.float32)
        valid = np.isfinite(disp) & (disp > 0.1) & (denom > 0)
        np.divide(self.fx * self.baseline_m, denom, out=depth, where=valid)
        valid &= np.isfinite(depth) & (depth >= self.min_depth_m) & (depth <= self.max_depth_m)
        depth[~valid] = 0.0
        depth_mm = np.rint(depth * 1000.0).astype(np.uint16)
        if self.depth_output_maps is not None:
            depth_mm = cv2.remap(depth_mm, *self.depth_output_maps, cv2.INTER_NEAREST,
                                 borderMode=cv2.BORDER_CONSTANT, borderValue=0)
        depth_mm[~self.valid_fov] = 0
        return rect_l, rect_r, depth_mm, None

    def close(self):
        if self.ffs is not None:
            self.ffs.close()


def open_nvenc_writer(output_path: Path, width: int, height: int, fps: int) -> subprocess.Popen:
    output_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{width}x{height}", "-r", str(fps), "-i", "-",
        "-an", "-c:v", "h264_nvenc",
        "-preset", "p4", "-rc", "vbr", "-cq", "23", "-b:v", "0",
        "-g", "2", "-bf", "0", "-pix_fmt", "yuv420p", "-movflags", "+faststart",
        "-y", str(output_path),
    ]
    return subprocess.Popen(cmd, stdin=subprocess.PIPE, stderr=subprocess.PIPE)


def close_nvenc_writer(proc: subprocess.Popen, label: str) -> None:
    if proc.stdin:
        proc.stdin.close()
    stderr = proc.stderr.read().decode("utf-8", errors="replace") if proc.stderr else ""
    ret = proc.wait()
    if ret != 0:
        raise RuntimeError(f"ffmpeg h264_nvenc failed for {label} (code {ret}): {stderr[-2000:]}")


def make_preview_rgb(depth_mm: np.ndarray, lo_m: float, hi_m: float) -> np.ndarray:
    valid = depth_mm > 0
    d_m = depth_mm.astype(np.float32) / 1000.0
    norm = np.clip((hi_m - d_m) / max(hi_m - lo_m, 1e-6) * 255.0, 0, 255).astype(np.uint8)
    bgr = cv2.applyColorMap(norm, cv2.COLORMAP_TURBO)
    bgr[~valid] = 0
    return cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)


def compute_image_stats(samples: list[np.ndarray]) -> dict:
    # samples: list of (H, W, 3) uint8 arrays
    arr = np.stack(samples, axis=0).astype(np.float64) / 255.0  # (N, H, W, 3)
    mean = arr.mean(axis=(0, 1, 2))
    std = arr.std(axis=(0, 1, 2))
    mn = arr.min(axis=(0, 1, 2))
    mx = arr.max(axis=(0, 1, 2))
    return {
        "min": [[[float(v)]] for v in mn],
        "max": [[[float(v)]] for v in mx],
        "mean": [[[float(v)]] for v in mean],
        "std": [[[float(v)]] for v in std],
        "count": [len(samples)],
    }


def compute_depth_stats(valid_depths_mm: list[np.ndarray]) -> dict:
    vals = np.concatenate([v for v in valid_depths_mm if v.size > 0]) if valid_depths_mm else np.array([], dtype=np.uint16)
    if vals.size == 0:
        return {"min": [[[0.0]]], "max": [[[0.0]]], "mean": [[[0.0]]], "std": [[[0.0]]], "count": [0]}
    f = vals.astype(np.float64)
    return {
        "min": [[[float(f.min())]]],
        "max": [[[float(f.max())]]],
        "mean": [[[float(f.mean())]]],
        "std": [[[float(f.std())]]],
        "count": [len(valid_depths_mm)],
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input_dir", type=Path, help="Source LeRobot v2.1 dataset directory")
    parser.add_argument("output_dir", type=Path, help="Output LeRobot v2.1 dataset directory")
    parser.add_argument("--calibration", type=Path, required=True, help="Calibration JSON (translation_unit=meters)")
    parser.add_argument("--left-key", default="observation.images.camera2", help="Left eye video feature key (rectified depth aligns to this camera)")
    parser.add_argument("--right-key", default="observation.images.camera1", help="Right eye video feature key")
    parser.add_argument("--num-episodes", type=int, default=20, help="Number of episodes to convert from index 0")
    parser.add_argument("--alpha", type=float, default=0.40, help="stereoRectify alpha (0.0=crop, 0.40=1.0x zero-zoom)")
    parser.add_argument("--cx-shift", type=float, default=0.0, help="Subtract from both P1/P2 cx to pan view right (px at output width)")
    parser.add_argument("--inference-width", type=int, default=640)
    parser.add_argument("--inference-height", type=int, default=360)
    parser.add_argument("--max-disp", type=int, default=192)
    parser.add_argument("--iters", type=int, default=4)
    parser.add_argument("--min-depth-m", type=float, default=0.1)
    parser.add_argument("--max-depth-m", type=float, default=3.0)
    parser.add_argument("--preview-min-m", type=float, default=0.5)
    parser.add_argument("--preview-max-m", type=float, default=0.9)
    parser.add_argument("--temporal-filter", action="store_true", help="Apply motion-gated TemporalDepthFilter per episode")
    parser.add_argument("--ffs-python", default="/home/zju/lerobot_ws/stereo_sim/env/ffs/bin/python", help="Python environment with Fast-FoundationStereo (torch + CUDA)")
    parser.add_argument("--ffs-repo", default="/home/zju/lerobot_ws/stereo_sim/models/ffs_repo")
    parser.add_argument("--ffs-checkpoint", default="/home/zju/lerobot_ws/stereo_sim/models/c-fast/model_best_bp2_serialize.pth")
    parser.add_argument("--overwrite", action="store_true")
    args = parser.parse_args()

    src = args.input_dir.resolve()
    dst = args.output_dir.resolve()
    if dst.exists():
        if args.overwrite:
            shutil.rmtree(dst)
        else:
            raise FileExistsError(f"Output directory already exists: {dst}")

    info = json.loads((src / "meta/info.json").read_text(encoding="utf-8"))
    if info.get("codebase_version") != "v2.1":
        raise ValueError(f"Expected LeRobot v2.1 dataset, got {info.get('codebase_version')}")

    episodes = [
        json.loads(line)
        for line in (src / "meta/episodes.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    episodes_stats = {
        row["episode_index"]: row
        for line in (src / "meta/episodes_stats.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
        for row in [json.loads(line)]
    }
    selected = episodes[: args.num_episodes]
    if not selected:
        raise ValueError("No episodes selected")

    fps = int(info["fps"])
    chunks_size = int(info.get("chunks_size", 1000))
    left_feat = info["features"][args.left_key]
    height, width = int(left_feat["shape"][0]), int(left_feat["shape"][1])
    video_keys = [k for k, v in info["features"].items() if v.get("dtype") == "video"]
    other_video_keys = [k for k in video_keys if k not in (args.left_key, args.right_key)]

    ffs_cfg = {
        "python": args.ffs_python,
        "repo": args.ffs_repo,
        "checkpoint": args.ffs_checkpoint,
        "iters": args.iters,
        "max_disp": args.max_disp,
        "tile_height": 0,
    }
    sd = RectifiedFfsDepth(
        args.calibration,
        width=width,
        height=height,
        alpha=args.alpha,
        cx_shift=args.cx_shift,
        min_depth_m=args.min_depth_m,
        max_depth_m=args.max_depth_m,
        ffs_config=ffs_cfg,
        inference_width=args.inference_width,
        inference_height=args.inference_height,
    )

    (dst / "meta").mkdir(parents=True, exist_ok=True)
    shutil.copy2(args.calibration, dst / "meta/calibration.json")
    shutil.copy2(src / "meta/tasks.jsonl", dst / "meta/tasks.jsonl")

    total_frames = 0
    new_episodes = []
    new_episodes_stats = []
    t_all = time.monotonic()

    temporal_filter = None
    if args.temporal_filter:
        sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bridge"))
        from temporal_depth import TemporalDepthConfig, TemporalDepthFilter
        temporal_filter = TemporalDepthFilter(
            TemporalDepthConfig(alpha=0.20, max_depth_change_mm=120.0, edge_threshold_mm=40.0)
        )

    try:
        for out_ep_idx, ep_meta in enumerate(selected):
            src_ep_idx = int(ep_meta["episode_index"])
            src_chunk = src_ep_idx // chunks_size
            dst_chunk = out_ep_idx // chunks_size
            ep_len = int(ep_meta["length"])
            t_ep = time.monotonic()

            src_parquet = src / f"data/chunk-{src_chunk:03d}/episode_{src_ep_idx:06d}.parquet"
            table = pq.read_table(src_parquet)
            if table.num_rows != ep_len:
                raise ValueError(f"Episode {src_ep_idx} parquet rows {table.num_rows} != length {ep_len}")
            ep_timestamps = table["timestamp"].to_numpy().astype(np.float64)
            if temporal_filter is not None:
                temporal_filter.reset()

            left_mp4 = src / f"videos/chunk-{src_chunk:03d}/{args.left_key}/episode_{src_ep_idx:06d}.mp4"
            right_mp4 = src / f"videos/chunk-{src_chunk:03d}/{args.right_key}/episode_{src_ep_idx:06d}.mp4"
            cap_l = cv2.VideoCapture(str(left_mp4))
            cap_r = cv2.VideoCapture(str(right_mp4))

            out_left_mp4 = dst / f"videos/chunk-{dst_chunk:03d}/{args.left_key}/episode_{out_ep_idx:06d}.mp4"
            out_right_mp4 = dst / f"videos/chunk-{dst_chunk:03d}/{args.right_key}/episode_{out_ep_idx:06d}.mp4"
            out_prev_mp4 = dst / f"videos/chunk-{dst_chunk:03d}/observation.images.depth_preview/episode_{out_ep_idx:06d}.mp4"
            w_l = open_nvenc_writer(out_left_mp4, width, height, fps)
            w_r = open_nvenc_writer(out_right_mp4, width, height, fps)
            w_p = open_nvenc_writer(out_prev_mp4, width, height, fps)

            depth_rows = []
            sample_stride = max(1, ep_len // 12)
            samples_l, samples_r, samples_p, samples_d = [], [], [], []
            valid_fracs = []

            for fidx in range(ep_len):
                ok_l, bgr_l = cap_l.read()
                ok_r, bgr_r = cap_r.read()
                if not ok_l or not ok_r:
                    raise RuntimeError(f"Episode {src_ep_idx} frame {fidx}: video decode ended early")
                rgb_l = cv2.cvtColor(bgr_l, cv2.COLOR_BGR2RGB)
                rgb_r = cv2.cvtColor(bgr_r, cv2.COLOR_BGR2RGB)

                rect_l, rect_r, depth_mm, _ = sd.compute(rgb_l, rgb_r)
                if temporal_filter is not None:
                    depth_mm, _ = temporal_filter.update(depth_mm, rect_l, float(ep_timestamps[fidx]))
                preview_rgb = make_preview_rgb(depth_mm, args.preview_min_m, args.preview_max_m)

                w_l.stdin.write(np.ascontiguousarray(rect_l).tobytes())
                w_r.stdin.write(np.ascontiguousarray(rect_r).tobytes())
                w_p.stdin.write(np.ascontiguousarray(preview_rgb).tobytes())

                ok_enc, png_buf = cv2.imencode(".png", depth_mm, [cv2.IMWRITE_PNG_COMPRESSION, 1])
                if not ok_enc:
                    raise RuntimeError(f"PNG encode failed at ep {src_ep_idx} frame {fidx}")
                depth_rows.append({"bytes": png_buf.tobytes(), "path": f"frame-{fidx:06d}.png"})

                if fidx % sample_stride == 0:
                    samples_l.append(rect_l)
                    samples_r.append(rect_r)
                    samples_p.append(preview_rgb)
                    v = depth_mm[depth_mm > 0]
                    samples_d.append(v)
                    valid_fracs.append(float((depth_mm > 0).mean()))

            cap_l.release()
            cap_r.release()
            close_nvenc_writer(w_l, f"ep{out_ep_idx} left")
            close_nvenc_writer(w_r, f"ep{out_ep_idx} right")
            close_nvenc_writer(w_p, f"ep{out_ep_idx} depth_preview")

            # Copy extra camera videos without re-encoding
            for ok_key in other_video_keys:
                src_v = src / f"videos/chunk-{src_chunk:03d}/{ok_key}/episode_{src_ep_idx:06d}.mp4"
                dst_v = dst / f"videos/chunk-{dst_chunk:03d}/{ok_key}/episode_{out_ep_idx:06d}.mp4"
                dst_v.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src_v, dst_v)

            # Build updated parquet table with observation.images.depth column
            depth_struct_type = pa.struct([("bytes", pa.binary()), ("path", pa.string())])
            depth_arr = pa.array(depth_rows, type=depth_struct_type)
            # Re-index global index & episode_index cleanly
            ep_idx_arr = pa.array([out_ep_idx] * ep_len, type=pa.int64())
            global_idx_arr = pa.array(range(total_frames, total_frames + ep_len), type=pa.int64())

            cols = {}
            for name in table.column_names:
                if name == "episode_index":
                    cols[name] = ep_idx_arr
                elif name == "index":
                    cols[name] = global_idx_arr
                else:
                    cols[name] = table[name]
            # Insert depth right before timestamp
            out_names = []
            out_arrays = []
            inserted = False
            for name in table.column_names:
                if name == "timestamp" and not inserted:
                    out_names.append("observation.images.depth")
                    out_arrays.append(depth_arr)
                    inserted = True
                out_names.append(name)
                out_arrays.append(cols[name])
            if not inserted:
                out_names.append("observation.images.depth")
                out_arrays.append(depth_arr)

            new_table = pa.Table.from_arrays(out_arrays, names=out_names)
            # Update huggingface metadata
            meta_dict = dict(table.schema.metadata or {})
            if b"huggingface" in meta_dict:
                hf = json.loads(meta_dict[b"huggingface"].decode("utf-8"))
                hf.setdefault("info", {}).setdefault("features", {})["observation.images.depth"] = {"_type": "Image"}
                meta_dict[b"huggingface"] = json.dumps(hf).encode("utf-8")
            new_table = new_table.replace_schema_metadata(meta_dict)

            dst_parquet = dst / f"data/chunk-{dst_chunk:03d}/episode_{out_ep_idx:06d}.parquet"
            dst_parquet.parent.mkdir(parents=True, exist_ok=True)
            pq.write_table(new_table, dst_parquet)

            new_ep = dict(ep_meta)
            new_ep["episode_index"] = out_ep_idx
            new_episodes.append(new_ep)

            st = dict(episodes_stats[src_ep_idx])
            st["episode_index"] = out_ep_idx
            st_stats = dict(st["stats"])
            st_stats[args.left_key] = compute_image_stats(samples_l)
            st_stats[args.right_key] = compute_image_stats(samples_r)
            st_stats["observation.images.depth_preview"] = compute_image_stats(samples_p)
            st_stats["observation.images.depth"] = compute_depth_stats(samples_d)
            st_stats["episode_index"] = {"min": [out_ep_idx], "max": [out_ep_idx], "mean": [float(out_ep_idx)], "std": [0.0], "count": [ep_len]}
            st_stats["index"] = {
                "min": [total_frames],
                "max": [total_frames + ep_len - 1],
                "mean": [float(total_frames + (ep_len - 1) / 2.0)],
                "std": [float(np.std(np.arange(total_frames, total_frames + ep_len)))],
                "count": [ep_len],
            }
            st["stats"] = st_stats
            new_episodes_stats.append(st)

            total_frames += ep_len
            dt_ep = time.monotonic() - t_ep
            mean_valid = float(np.mean(valid_fracs)) * 100.0 if valid_fracs else 0.0
            print(
                f"[ep {out_ep_idx + 1:02d}/{len(selected):02d}] src_ep={src_ep_idx} frames={ep_len} "
                f"time={dt_ep:.1f}s ({dt_ep / ep_len * 1000:.1f} ms/f) valid={mean_valid:.1f}%",
                flush=True,
            )
    finally:
        sd.close()

    # Write meta/episodes.jsonl & meta/episodes_stats.jsonl
    (dst / "meta/episodes.jsonl").write_text(
        "\n".join(json.dumps(e, ensure_ascii=False) for e in new_episodes) + "\n",
        encoding="utf-8",
    )
    (dst / "meta/episodes_stats.jsonl").write_text(
        "\n".join(json.dumps(s, ensure_ascii=False) for s in new_episodes_stats) + "\n",
        encoding="utf-8",
    )

    # Write updated meta/info.json
    new_info = dict(info)
    new_features = dict(info["features"])
    new_features["observation.images.depth"] = {
        "dtype": "image",
        "shape": [height, width, 1],
        "names": ["height", "width", "channel"],
        "info": {
            "is_depth_map": True,
            "depth_unit": "mm",
            "invalid_value": 0,
            "preview_range_m": [args.preview_min_m, args.preview_max_m],
        },
    }
    new_features["observation.images.depth_preview"] = {
        "dtype": "video",
        "shape": [height, width, 3],
        "names": ["height", "width", "channel"],
        "info": {
            "video.height": height,
            "video.width": width,
            "video.codec": "h264",
            "video.pix_fmt": "yuv420p",
            "video.is_depth_map": False,
            "video.fps": fps,
            "video.channels": 3,
            "has_audio": False,
        },
    }
    new_info["features"] = new_features
    new_info["total_episodes"] = len(new_episodes)
    new_info["total_frames"] = total_frames
    new_info["total_videos"] = len(new_episodes) * (len(video_keys) + 1)
    new_info["total_chunks"] = (len(new_episodes) - 1) // chunks_size + 1
    new_info["splits"] = {"train": f"0:{len(new_episodes)}"}
    (dst / "meta/info.json").write_text(json.dumps(new_info, indent=4) + "\n", encoding="utf-8")

    # Write meta/depth.json
    depth_meta = {
        **sd.algorithm_metadata,
        "depth_unit": "mm",
        "dtype": "uint16",
        "invalid_value": 0,
        "resolution": [width, height],
        "inference_resolution": [args.inference_width, args.inference_height],
        "min_depth_m": args.min_depth_m,
        "max_depth_m": args.max_depth_m,
        "baseline_m": sd.baseline_m,
        "alignment": f"rectified {args.left_key}",
        "stereo_left_key": args.left_key,
        "stereo_right_key": args.right_key,
        "storage": "lossless PNG bytes embedded in episode parquet observation.images.depth",
        "preview_feature": "observation.images.depth_preview (visualization only)",
        "source": "offline inferred stereo depth via Fast-FoundationStereo",
        "left_projection": sd.projections[0].tolist(),
        "display_range_m": [args.preview_min_m, args.preview_max_m],
        "rectify_alpha": args.alpha,
        "rectify_cx_shift": args.cx_shift,
        "temporal_postprocess": temporal_filter.metadata if temporal_filter is not None else None,
        "source_dataset": str(src),
    }
    (dst / "meta/depth.json").write_text(json.dumps(depth_meta, indent=2) + "\n", encoding="utf-8")

    elapsed = time.monotonic() - t_all
    print(
        f"DONE! Converted {len(new_episodes)} episodes ({total_frames} frames) to {dst} "
        f"in {elapsed / 60:.2f} min ({elapsed / max(total_frames, 1) * 1000:.1f} ms/frame).",
        flush=True,
    )


if __name__ == "__main__":
    main()
