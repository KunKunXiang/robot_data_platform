#!/usr/bin/env python3
"""Convert synchronized SO-101 ROS2 MCAP episodes into a LeRobot v3 dataset.

The recorder stores controller targets and actual joint feedback separately.
Policies learn the former as ``action`` and use the latter as
``observation.state``.  This tool samples all streams onto a fixed clock so
that output video has a constant FPS; source_time retains gaps from omitted samples.
"""

from __future__ import annotations

import argparse
import bisect
import gc
import json
import os
import shutil
import sys
import time
from contextlib import nullcontext
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import cv2
import numpy as np
import rosbag2_py
from rclpy.serialization import deserialize_message
from sensor_msgs.msg import CompressedImage, Image, JointState
from std_msgs.msg import Float64MultiArray

# Keep the converter self-contained while reusing the repository's LeRobot API
# compatibility layer.
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bridge"))
from lerobot_dataset_compat import create_dataset, finalize_dataset, resume_dataset
from conversion_support import configured_encoders, load_checkpoint, require_encoder, write_json


JOINT_NAMES = ["1", "2", "3", "4", "5", "6"]
CAMERA1_TOPIC = "/camera1/image_raw"
CAMERA2_TOPIC = "/camera2/image_raw"
# 4K H264 录制：raw 720p 双路 165 MB/s 会掉帧，H264 双路约 8 MB/s 满 30 Hz。
H264_CAMERA_TOPICS = ("/camera1/image_h264", "/camera2/image_h264")
# Legacy USB JPEG recordings remain readable alongside native H264 recordings.
EXTRA_CAMERA_TOPICS = {
    "/camera3/image_raw/compressed": "camera3",
    "/camera4/image_raw/compressed": "camera4",
}
STATE_TOPIC = "/joint_states"
ARM_COMMAND_TOPIC = "/arm_position_controller/commands"
GRIPPER_COMMAND_TOPIC = "/gripper_position_controller/commands"


@dataclass
class Timed:
    timestamp: int
    value: Any


def image_from_message(message: Image) -> np.ndarray:
    channels = {"mono8": 1, "bgr8": 3, "rgb8": 3, "bgra8": 4, "rgba8": 4}.get(message.encoding)
    if channels is None:
        raise ValueError(f"unsupported image encoding: {message.encoding}")
    row_bytes = int(message.step or message.width * channels)
    raw = np.frombuffer(message.data, dtype=np.uint8)
    if raw.size < int(message.height) * row_bytes:
        raise ValueError("truncated image message")
    image = raw[: int(message.height) * row_bytes].reshape(int(message.height), row_bytes)
    image = image[:, : int(message.width) * channels].reshape(int(message.height), int(message.width), channels)
    if message.encoding == "bgr8":
        return image.copy()
    if message.encoding == "rgb8":
        return cv2.cvtColor(image, cv2.COLOR_RGB2BGR)
    if message.encoding == "bgra8":
        return cv2.cvtColor(image, cv2.COLOR_BGRA2BGR)
    if message.encoding == "rgba8":
        return cv2.cvtColor(image, cv2.COLOR_RGBA2BGR)
    return cv2.cvtColor(image, cv2.COLOR_GRAY2BGR)


def fixed_joint_state(message: JointState) -> np.ndarray:
    values = {name: value for name, value in zip(message.name, message.position)}
    if any(name not in values for name in JOINT_NAMES):
        raise ValueError("Joint feedback must contain joints 1..6")
    return np.asarray([values[name] for name in JOINT_NAMES], dtype=np.float32)


class H264Frames:
    """Decode access units in bag order; map monotonic, no-B-frame source stamps.

    Drop the incomplete initial GOP and verify decoded count before committing
    an episode. Reordered capture stamps are refused instead of silently pairing
    frames with the wrong timestamps.
    """

    def __init__(self, timestamps: list[int], payloads: list[bytes], decoder_threads: int = 8):
        import av
        import io
        import re

        start = None
        for index, payload in enumerate(payloads):
            types = {payload[m.end()] & 31 for m in re.finditer(b"\x00\x00\x01", payload)
                     if m.end() < len(payload)}
            if {5, 7, 8}.issubset(types):
                start = index
                break
        if start is None:
            raise ValueError("No complete SPS/PPS/IDR access unit in H264 stream")
        self.timestamps = timestamps[start:]
        self.dropped_prefix = start
        if any(b <= a for a, b in zip(self.timestamps, self.timestamps[1:])):
            raise ValueError("H264 capture timestamps are not strictly increasing; frame mapping needs inspection")
        self.container = av.open(io.BytesIO(b"".join(payloads[start:])), format="h264")
        self.container.streams.video[0].thread_type = "AUTO"
        self.container.streams.video[0].thread_count = decoder_threads
        self.decoder = self.container.decode(video=0)
        self.cursor = -1
        self.cache: dict[int, np.ndarray] = {}
        self.closed = False

    def nearest_index(self, timestamp: int, max_delta_ns: int):
        index = bisect.bisect_left(self.timestamps, timestamp)
        candidates = [i for i in (index - 1, index) if 0 <= i < len(self.timestamps)]
        if not candidates:
            return None
        best = min(candidates, key=lambda i: abs(self.timestamps[i] - timestamp))
        return best if abs(self.timestamps[best] - timestamp) <= max_delta_ns else None

    def frame(self, index: int) -> np.ndarray:
        while self.cursor < index:
            picture = next(self.decoder, None)
            if picture is None:
                raise ValueError("H264 decoder ended before timestamp list")
            if picture.pict_type == 3:
                raise ValueError("B-frame H264 requires a presentation timestamp mapping")
            self.cursor += 1
            if self.cursor == index:
                self.cache = {index: picture.to_ndarray(format="bgr24")}
        if index not in self.cache:
            raise ValueError("Nonmonotonic camera sample")
        return self.cache[index]

    def close(self, validate: bool = True) -> None:
        if self.closed:
            return
        try:
            if validate:
                for picture in self.decoder:
                    if picture.pict_type == 3:
                        raise ValueError("B-frame H264 requires a presentation timestamp mapping")
                    self.cursor += 1
                if self.cursor + 1 != len(self.timestamps):
                    raise ValueError(f"H264 decoded frames {self.cursor + 1} != timestamps {len(self.timestamps)}")
        finally:
            self.container.close()
            self.closed = True


def detect_camera_source(topic_types: dict[str, str], requested: str) -> str:
    if requested != "auto":
        return requested
    has_h264 = all(topic_types.get(topic) == "sensor_msgs/msg/CompressedImage" for topic in H264_CAMERA_TOPICS)
    has_raw = all(topic_types.get(topic) == "sensor_msgs/msg/Image" for topic in (CAMERA1_TOPIC, CAMERA2_TOPIC))
    if has_h264:
        return "h264"
    if has_raw:
        return "raw"
    raise ValueError("bag 里既没有 H264 也没有 raw 相机话题")


def message_timestamp(message, received: int, source: str) -> int:
    if source == "received":
        return received
    stamp = message.header.stamp.sec * 1_000_000_000 + message.header.stamp.nanosec
    if stamp <= 0 or abs(stamp - received) > 60_000_000_000:
        raise ValueError("Missing capture timestamp or clocks differ by over 60 seconds; "
                         "inspect recording or explicitly use --timestamp-source received")
    return stamp


def read_episode(path: Path, camera_source: str = "auto",
                 timestamp_source: str = "header", decoder_threads: int = 8
                 ) -> tuple[dict[str, Any], dict[str, "H264Frames"]]:
    reader = rosbag2_py.SequentialReader()
    reader.open(rosbag2_py.StorageOptions(uri=str(path), storage_id="mcap"), rosbag2_py.ConverterOptions("cdr", "cdr"))
    topic_types = {item.name: item.type for item in reader.get_all_topics_and_types()}
    camera_source = detect_camera_source(topic_types, camera_source)
    cameras = H264_CAMERA_TOPICS if camera_source == "h264" else (CAMERA1_TOPIC, CAMERA2_TOPIC)
    expected_camera_type = "sensor_msgs/msg/CompressedImage" if camera_source == "h264" else "sensor_msgs/msg/Image"

    required = {
        cameras[0]: expected_camera_type, cameras[1]: expected_camera_type,
        STATE_TOPIC: "sensor_msgs/msg/JointState", ARM_COMMAND_TOPIC: "std_msgs/msg/Float64MultiArray",
        GRIPPER_COMMAND_TOPIC: "std_msgs/msg/Float64MultiArray",
    }
    missing = [topic for topic, expected in required.items() if topic_types.get(topic) != expected]
    if missing:
        raise ValueError(f"missing or incompatible topics: {', '.join(missing)}")

    data: dict[str, Any] = {"camera1": [], "camera2": [], "state": [], "arm_command": [], "gripper_command": []}
    optional = {topic: key for topic, key in EXTRA_CAMERA_TOPICS.items()
                if topic_types.get(topic) == "sensor_msgs/msg/CompressedImage"}
    h264_topics = {cameras[0]: "camera1", cameras[1]: "camera2"} if camera_source == "h264" else {}
    for camera in ("camera3", "camera4"):
        topic = f"/{camera}/image_h264"
        if topic_types.get(topic) == "sensor_msgs/msg/CompressedImage":
            h264_topics[topic] = camera
            optional = {name: key for name, key in optional.items() if key != camera}
    for key in list(optional.values()) + list(h264_topics.values()):
        data[key] = []
    h264_payloads: dict[str, list[bytes]] = {topic: [] for topic in h264_topics}
    while reader.has_next():
        topic, raw, timestamp = reader.read_next()
        if topic in h264_topics:
            message = deserialize_message(raw, CompressedImage)
            data[h264_topics[topic]].append(message_timestamp(message, timestamp, timestamp_source))
            h264_payloads[topic].append(bytes(message.data))
        elif topic == cameras[0] or topic == cameras[1]:
            key = "camera1" if topic == cameras[0] else "camera2"
            message = deserialize_message(raw, Image)
            data[key].append(Timed(message_timestamp(message, timestamp, timestamp_source), image_from_message(message)))
        elif topic in optional:
            message = deserialize_message(raw, CompressedImage)
            data[optional[topic]].append(
                Timed(message_timestamp(message, timestamp, timestamp_source), bytes(message.data)))
        elif topic == STATE_TOPIC:
            message = deserialize_message(raw, JointState)
            value = fixed_joint_state(message)
            data["state"].append(Timed(message_timestamp(message, timestamp, timestamp_source), value))
        elif topic == ARM_COMMAND_TOPIC:
            value = list(deserialize_message(raw, Float64MultiArray).data)
            if len(value) != 5:
                raise ValueError("Arm command must contain five joint targets")
            data["arm_command"].append(Timed(timestamp, value))
        elif topic == GRIPPER_COMMAND_TOPIC:
            value = list(deserialize_message(raw, Float64MultiArray).data)
            if len(value) != 1:
                raise ValueError("Gripper command must contain one target")
            data["gripper_command"].append(Timed(timestamp, value[0]))

    for key, samples in data.items():
        if not samples:
            raise ValueError(f"Required stream is empty: {key}")
        if key not in h264_topics.values():
            samples.sort(key=lambda item: item.timestamp)
    videos: dict[str, "H264Frames"] = {}
    for topic, key in h264_topics.items():
        try:
            videos[key] = H264Frames(data[key], h264_payloads[topic], decoder_threads)
        except BaseException:
            for video in videos.values():
                video.close(validate=False)
            raise
        data[key] = []
    return data, videos


def fit_resize(image: np.ndarray, box: tuple[int, int]) -> np.ndarray:
    """等比缩放到 box 以内：不同长宽比的相机不会被拉变形。"""
    box_w, box_h = box
    height, width = image.shape[:2]
    scale = min(box_w / width, box_h / height)
    if abs(scale - 1.0) < 1e-3:
        return image
    return cv2.resize(image, (max(2, round(width * scale)), max(2, round(height * scale))),
                      interpolation=cv2.INTER_AREA)


def camera_sample(images, video, timestamp: int, max_delta_ns: int, size):
    """raw 用内存里的 Timed 列表，h264 用解码后的视频按帧号取图。"""
    if video is not None:
        index = video.nearest_index(timestamp, max_delta_ns)
        if index is None:
            return None
        image, stamp = video.frame(index), video.timestamps[index]
    else:
        sample = select_sample(images, [item.timestamp for item in images], timestamp, max_delta_ns)
        if sample is None:
            return None
        image, stamp = sample.value, sample.timestamp
    if size is not None:
        image = fit_resize(image, size)
    return Timed(stamp, image)


def task_for_episode(path: Path, fallback: str) -> str:
    sidecar = path.with_suffix(".json")
    if not sidecar.is_file():
        return fallback
    try:
        task = json.loads(sidecar.read_text(encoding="utf-8")).get("task", fallback)
        return task if isinstance(task, str) and task.strip() else fallback
    except (OSError, json.JSONDecodeError):
        return fallback


def features(shapes: dict[str, tuple[int, ...]]) -> dict[str, dict[str, Any]]:
    spec: dict[str, dict[str, Any]] = {
        "observation.state": {"dtype": "float32", "shape": (6,), "names": JOINT_NAMES},
        "action": {"dtype": "float32", "shape": (6,), "names": JOINT_NAMES},
    }
    for key, shape in shapes.items():
        spec[f"observation.images.{key}"] = {
            "dtype": "video", "shape": shape, "names": ["height", "width", "channel"]}
    return spec


def select_sample(samples: list[Timed], stamps: list[int], timestamp: int,
                  tolerance: int, causal: bool = False) -> Timed | None:
    index = (bisect.bisect_right(stamps, timestamp) - 1 if causal
             else bisect.bisect_left(stamps, timestamp))
    candidates = [index] if causal else [index - 1, index]
    candidates = [i for i in candidates if 0 <= i < len(stamps)]
    if not candidates:
        return None
    best = min(candidates, key=lambda i: abs(stamps[i] - timestamp))
    return samples[best] if abs(stamps[best] - timestamp) <= tolerance else None


def episode_records(streams, videos, args, report):
    """Yield one synchronized RGB/state/action record at a time (bounded RAM)."""
    stamps = {key: [x.timestamp for x in items] for key, items in streams.items() if items}
    start = max([items[0] for items in stamps.values()] + [v.timestamps[0] for v in videos.values()])
    end = min([items[-1] for items in stamps.values()] + [v.timestamps[-1] for v in videos.values()])
    if end <= start:
        raise ValueError('Streams have no overlapping interval')
    report.update(duration_s=(end - start) / 1e9, skipped={key: 0 for key in streams},
                  frames=0, max_stereo_skew_ms=0., max_source_gap_s=0.,
                  dropped_initial_h264_frames={key: v.dropped_prefix for key, v in videos.items()})
    report['skipped']['stereo_pair'] = 0
    image_size = (args.image_width, args.image_height) if args.image_width else None
    last = None
    for timestamp in range(start, end + 1, round(1e9 / args.fps)):
        c1 = camera_sample(streams['camera1'], videos.get('camera1'), timestamp,
                           args.image_limit_ns, image_size)
        c2 = camera_sample(streams['camera2'], videos.get('camera2'),
                           c1.timestamp if c1 else timestamp, args.image_limit_ns, image_size)
        values = {'camera1': c1, 'camera2': c2}
        for key in stamps:
            if key in ('camera1', 'camera2'):
                continue
            causal = key in ('arm_command', 'gripper_command')
            limit = args.command_limit_ns if causal else (args.state_limit_ns if key == 'state' else args.image_limit_ns)
            values[key] = select_sample(streams[key], stamps[key], timestamp, limit, causal)
        for key in ("camera3", "camera4"):
            if key in videos:
                values[key] = camera_sample([], videos[key], timestamp, args.image_limit_ns, image_size)
        missing = [key for key, value in values.items() if value is None]
        if missing:
            for key in missing:
                report['skipped'][key] += 1
            continue
        skew = abs(c1.timestamp - c2.timestamp)
        if skew > args.stereo_limit_ns:
            report['skipped']['stereo_pair'] += 1
            continue
        state = values['state'].value
        action = np.asarray([*values['arm_command'].value, values['gripper_command'].value], np.float32)
        if not np.isfinite(state).all() or not np.isfinite(action).all():
            raise ValueError('Nonfinite state/action values')
        images = {'camera1': c1.value, 'camera2': c2.value}
        for key in ('camera3', 'camera4'):
            if key not in values:
                continue
            if key in videos:
                images[key] = values[key].value
                continue
            image = cv2.imdecode(np.frombuffer(values[key].value, np.uint8), cv2.IMREAD_COLOR)
            if image is None:
                raise ValueError(f'{key}: JPEG decode failed')
            images[key] = fit_resize(image, image_size) if image_size else image
        record = {'observation.state': state, 'action': action,
                  'observation.source_time': np.asarray([(timestamp - start) / 1e9], np.float64),
                  'observation.stereo_skew': np.asarray([skew / 1e9], np.float32)}
        record.update({f'observation.images.{key}': cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
                       for key, image in images.items()})
        report['frames'] += 1
        report['max_stereo_skew_ms'] = max(report['max_stereo_skew_ms'], skew / 1e6)
        if last is not None:
            report['max_source_gap_s'] = max(report['max_source_gap_s'], (timestamp - last) / 1e9)
        last = timestamp
        yield record
        if args.limit_frames and report['frames'] >= args.limit_frames:
            break


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description='Convert SO-101 ROS2 bags to RGB-only LeRobot v3 (ACT / pi0.5)')
    parser.add_argument('input', type=Path)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--repo-id', default='local/so101_rgb')
    parser.add_argument('--fps', type=int, default=30)
    parser.add_argument('--task', default='', help='fallback task if an episode JSON has no task')
    parser.add_argument('--episodes', nargs='*', type=int)
    parser.add_argument('--max-image-skew-ms', type=float, default=20.)
    parser.add_argument('--max-state-skew-ms', type=float, default=20.)
    parser.add_argument('--max-stereo-skew-ms', type=float, default=20.)
    parser.add_argument('--max-command-age-ms', type=float, default=40.)
    parser.add_argument('--camera-source', choices=('auto', 'raw', 'h264'), default='auto')
    parser.add_argument('--timestamp-source', choices=('header', 'received'), default='header')
    parser.add_argument('--image-width', type=int, default=1280)
    parser.add_argument('--image-height', type=int, default=720)
    parser.add_argument('--image-writer-threads', '--writer-threads', type=int, default=min(20, os.cpu_count() or 1))
    parser.add_argument('--decoder-threads', type=int, default=min(8, os.cpu_count() or 1))
    parser.add_argument('--opencv-threads', type=int, default=min(8, os.cpu_count() or 1))
    parser.add_argument('--encoder-threads', type=int, default=max(1, (os.cpu_count() or 1) // 4))
    parser.add_argument('--gpu-encode', action='store_true', help='four-camera parallel NVIDIA NVENC encoding')
    parser.add_argument('--video-quality', type=int, default=23, help='CPU CRF / NVENC CQ (not equivalent quality scales)')
    parser.add_argument('--resume', action='store_true')
    parser.add_argument('--limit-frames', type=int, help='small-sample verification only; fixed across resume')
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args(argv)
    if not 1 <= args.fps <= 30:
        parser.error('--fps must be between 1 and 30')
    if not args.dry_run and args.output is None:
        parser.error('--output is required unless --dry-run')
    if args.resume and (args.dry_run or args.output is None):
        parser.error('--resume requires --output and cannot be combined with --dry-run')
    if args.image_width < 0 or args.image_height < 0 or bool(args.image_width) != bool(args.image_height):
        parser.error('image dimensions must both be positive or both zero (preserve source size)')
    if any(value < 1 for value in (args.decoder_threads, args.opencv_threads, args.encoder_threads, args.image_writer_threads)):
        parser.error('thread counts must be positive')
    if args.limit_frames is not None and args.limit_frames < 1:
        parser.error('--limit-frames must be positive')
    if not 0 <= args.video_quality <= 51:
        parser.error('--video-quality must be between 0 and 51')
    for key, value in (('image', args.max_image_skew_ms), ('state', args.max_state_skew_ms),
                       ('stereo', args.max_stereo_skew_ms), ('command', args.max_command_age_ms)):
        if not np.isfinite(value) or value <= 0:
            parser.error('alignment tolerances must be finite and positive')
        setattr(args, key + '_limit_ns', round(value * 1e6))
    args.input = args.input.resolve()
    if args.output:
        args.output = args.output.resolve()
        if args.output == args.input or args.output.is_relative_to(args.input):
            parser.error('output must be outside the source dataset')
        if args.output.exists() and not (args.resume or args.dry_run):
            parser.error(f'output already exists: {args.output}')
    return args


def main(argv=None) -> None:
    args = parse_args(argv)
    sources = sorted(p for p in args.input.glob('episode_*') if p.is_dir())
    if args.episodes is not None:
        wanted = {f'episode_{item:04d}' for item in args.episodes}
        sources = [p for p in sources if p.name in wanted]
        if {p.name for p in sources} != wanted:
            raise ValueError('Some requested episodes do not exist')
    if not sources:
        raise ValueError('No episode directories found')
    cv2.setNumThreads(args.opencv_threads)
    encoding = {'encoder': 'h264_nvenc' if args.gpu_encode else 'libx264',
                'quality': args.video_quality, 'threads': args.encoder_threads}
    config = {key: getattr(args, key) for key in (
        'fps', 'camera_source', 'timestamp_source', 'image_limit_ns', 'state_limit_ns',
        'command_limit_ns', 'stereo_limit_ns', 'task', 'limit_frames')}
    config.update(input=str(args.input), image_size=[args.image_width, args.image_height],
                  depth=False, rgb_rectification=False, joint_units='radians', encoding=encoding,
                  sampling='fixed FPS; omitted samples retain original gaps in observation.source_time')
    dataset = None
    reports = []
    total = 0
    started = time.monotonic()
    progress = args.output.parent / (args.output.name + '.progress.json') if args.output else None

    def status(phase, **extra):
        value = {'status': phase, 'completed_episodes': len(reports), 'total_episodes': len(sources),
                 'frames_written': total, 'elapsed_s': round(time.monotonic() - started, 1), **extra}
        if progress and not args.dry_run:
            write_json(progress, value)
        print(json.dumps(value, ensure_ascii=False), flush=True)

    try:
        with configured_encoders() if not args.dry_run else nullcontext():
            if not args.dry_run:
                require_encoder(encoding['encoder'])
            if args.resume:
                reports, total = load_checkpoint(args.output, sources, config)
                if len(reports) == len(sources):
                    status('complete')
                    return
                dataset = resume_dataset(repo_id=args.repo_id, root=args.output,
                                         image_writer_threads=args.image_writer_threads,
                                         streaming_encoding=False)
                history = json.loads((args.output / 'meta/encoding_history.json').read_text())
                history.append({'starting_episode': len(reports), **encoding})
                write_json(args.output / 'meta/encoding_history.json', history)
                write_json(args.output / 'meta/conversion_config.json', config)
            for source in sources[len(reports):]:
                print(f'Reading {source.name}', flush=True)
                streams, videos = read_episode(source, args.camera_source, args.timestamp_source, args.decoder_threads)
                report = {'episode': source.name, 'dataset_episode': len(reports), 'video_encoder': encoding['encoder']}
                task = task_for_episode(source, args.task)
                if not task and not args.dry_run:
                    for video in videos.values():
                        video.close(validate=False)
                    raise ValueError(f'{source.name}: task missing; provide --task')
                try:
                    for record in episode_records(streams, videos, args, report):
                        if not args.dry_run:
                            if dataset is None:
                                shapes = {key.rsplit('.', 1)[1]: value.shape for key, value in record.items()
                                          if key.startswith('observation.images.')}
                                spec = features(shapes)
                                spec.update({
                                    'observation.source_time': {'dtype': 'float64', 'shape': (1,), 'names': ['seconds_from_episode_start']},
                                    'observation.stereo_skew': {'dtype': 'float32', 'shape': (1,), 'names': ['seconds']}})
                                dataset = create_dataset(repo_id=args.repo_id, fps=args.fps, root=args.output,
                                                         robot_type='so101_follower', features=spec,
                                                         image_writer_threads=args.image_writer_threads,
                                                         streaming_encoding=False)
                                write_json(args.output / 'meta/conversion_config.json', config)
                                write_json(args.output / 'meta/encoding_history.json', [{'starting_episode': 0, **encoding}])
                                mapping = args.input / 'merge_sources.json'
                                if mapping.exists():
                                    shutil.copy2(mapping, args.output / 'meta/merge_sources.json')
                            expected = {key for key, feature in dataset.features.items() if feature['dtype'] == 'video'}
                            actual = {key for key in record if key.startswith('observation.images.')}
                            if actual != expected or any(tuple(record[key].shape) != tuple(dataset.features[key]['shape']) for key in actual):
                                raise ValueError(f'{source.name}: camera keys or dimensions changed')
                            # Legacy LeRobot's thread writer otherwise has an unbounded queue.
                            writer = getattr(dataset, 'image_writer', None)
                            if writer is None and getattr(dataset, 'writer', None) is not None:
                                writer = getattr(dataset.writer, 'image_writer', None)
                            if writer is not None:
                                writer.queue.maxsize = max(2, args.image_writer_threads * 2)
                            dataset.add_frame({**record, 'task': task})
                        total += 1
                        if report['frames'] == 1 or report['frames'] % 60 == 0:
                            status('running', episode=source.name, episode_frames=report['frames'])
                    for video in videos.values():
                        video.close()
                finally:
                    for video in videos.values():
                        video.close(validate=False)
                if not report['frames']:
                    raise ValueError(f'{source.name}: no valid synchronized frames')
                status('encoding', episode=source.name, episode_frames=report['frames'])
                if dataset is not None:
                    dataset.save_episode(parallel_encoding=True)
                reports.append(report)
                if not args.dry_run:
                    write_json(args.output / 'meta/conversion_report.json', {'episodes': reports})
                del streams, videos
                gc.collect()
            if dataset is not None:
                finalize_dataset(dataset)
                dataset = None
            status('complete')
            print(json.dumps({'input': str(args.input), 'fps': args.fps, 'episodes': reports}, ensure_ascii=False, indent=2))
    except BaseException as error:
        status('interrupted' if isinstance(error, KeyboardInterrupt) else 'failed', error=repr(error))
        # Retain committed episodes and diagnostics. Never delete a user's output
        # directory because a later episode/encoder failed.
        raise
    finally:
        if dataset is not None:
            finalize_dataset(dataset)


if __name__ == '__main__':
    main()
