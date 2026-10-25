#!/usr/bin/env python3
"""Convert synchronized SO-101 ROS2 MCAP episodes into a LeRobot v3 dataset.

The recorder stores controller targets and actual joint feedback separately.
ACT must learn the former as ``action`` and use the latter as
``observation.state``.  This tool samples all streams onto a fixed clock so
that the resulting LeRobot episode has an honest, constant FPS.
"""

from __future__ import annotations

import argparse
import bisect
import json
import shutil
import sys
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
from lerobot_dataset_compat import create_dataset, finalize_dataset


JOINT_NAMES = ["1", "2", "3", "4", "5", "6"]
CAMERA1_TOPIC = "/camera1/image_raw"
CAMERA2_TOPIC = "/camera2/image_raw"
# 4K H264 录制：raw 720p 双路 165 MB/s 会掉帧，H264 双路约 8 MB/s 满 30 Hz。
H264_CAMERA_TOPICS = ("/camera1/image_h264", "/camera2/image_h264")
# USB 备用视角：相机直接输出 MJPG，按 JPEG 存储，转换时再解码。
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


def fixed_joint_state(message: JointState) -> np.ndarray | None:
    values = {name: value for name, value in zip(message.name, message.position)}
    if any(name not in values for name in JOINT_NAMES):
        return None
    return np.asarray([values[name] for name in JOINT_NAMES], dtype=np.float32)


def h264_nal_type(payload: bytes) -> int:
    """返回 payload 里第一个 NAL 的类型；找不到起始码时返回 -1。"""
    for marker, offset in ((b"\x00\x00\x00\x01", 4), (b"\x00\x00\x01", 3)):
        start = payload.find(marker)
        if start >= 0 and start + offset < len(payload):
            return payload[start + offset] & 0x1F
    return -1


class H264Frames:
    """H264 相机流：用 PyAV 顺序解码，按帧号取图。

    bag 里的帧是 AU 对齐、已插入 SPS/PPS 的 Annex-B 流，且编码器关闭了 B 帧，
    所以解码顺序与消息顺序一一对应，帧号可以直接映射到 header.stamp。
    """

    def __init__(self, timestamps: list[int], payloads: list[bytes]):
        if not payloads:
            raise ValueError("h264 相机没有收到任何帧")
        try:
            import av
        except ImportError as error:  # pragma: no cover
            raise ValueError(f"缺少 PyAV，无法解码 h264: {error}") from error
        import io

        # 录制起点可能落在 GOP 中间：第一个 SPS/IDR 之前的 P 帧没有参考帧，
        # 解不出来。丢掉这段残帧，并把时间戳一起裁掉，保证帧号与 stamp 仍然对齐。
        start = 0
        for index, payload in enumerate(payloads):
            if h264_nal_type(payload) in (5, 7):
                start = index
                break
        if start > 0:
            timestamps = timestamps[start:]
            payloads = payloads[start:]

        self.timestamps = timestamps
        stream = b"".join(payloads)
        # 先完整解一次确认帧数与消息数一致，避免帧号与时间戳错位。
        count = 0
        with av.open(io.BytesIO(stream), format="h264") as probe:
            for _ in probe.decode(video=0):
                count += 1
        if count != len(timestamps):
            raise ValueError(
                f"h264 解出 {count} 帧，但可用消息有 {len(timestamps)} 条；"
                "录制阶段丢帧，无法按帧号对齐时间戳")
        self.container = av.open(io.BytesIO(stream), format="h264")
        self.decoder = self.container.decode(video=0)
        self.cursor = -1
        self.cache: dict[int, np.ndarray] = {}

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
                raise ValueError(f"h264 解码提前结束，缺少第 {self.cursor + 1} 帧")
            self.cursor += 1
            self.cache[self.cursor] = picture.to_ndarray(format="bgr24")
            for stale in [key for key in self.cache if key < self.cursor - 3]:
                del self.cache[stale]
        if index not in self.cache:
            raise ValueError(f"第 {index} 帧已超出解码缓存窗口")
        return self.cache[index]

    def close(self) -> None:
        self.container.close()


def build_video_frames(timestamps: list[int], payloads: list[bytes]) -> "H264Frames":
    return H264Frames(timestamps, payloads)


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


def read_episode(path: Path, camera_source: str = "auto"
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
    for key in optional.values():
        data[key] = []
    h264_payloads: dict[str, list[bytes]] = {cameras[0]: [], cameras[1]: []}
    while reader.has_next():
        topic, raw, timestamp = reader.read_next()
        if topic == cameras[0] or topic == cameras[1]:
            key = "camera1" if topic == cameras[0] else "camera2"
            if camera_source == "h264":
                data[key].append(timestamp)
                h264_payloads[topic].append(bytes(deserialize_message(raw, CompressedImage).data))
            else:
                data[key].append(Timed(timestamp, image_from_message(deserialize_message(raw, Image))))
        elif topic in optional:
            data[optional[topic]].append(
                Timed(timestamp, bytes(deserialize_message(raw, CompressedImage).data)))
        elif topic == STATE_TOPIC:
            value = fixed_joint_state(deserialize_message(raw, JointState))
            if value is not None:
                data["state"].append(Timed(timestamp, value))
        elif topic == ARM_COMMAND_TOPIC:
            value = list(deserialize_message(raw, Float64MultiArray).data)
            if len(value) == 5:
                data["arm_command"].append(Timed(timestamp, value))
        elif topic == GRIPPER_COMMAND_TOPIC:
            value = list(deserialize_message(raw, Float64MultiArray).data)
            if len(value) == 1:
                data["gripper_command"].append(Timed(timestamp, value[0]))

    videos: dict[str, "H264Frames"] = {}
    if camera_source == "h264":
        for key, topic in (("camera1", cameras[0]), ("camera2", cameras[1])):
            videos[key] = build_video_frames(data[key], h264_payloads[topic])
        data["camera1"] = []
        data["camera2"] = []
    return data, videos


def nearest(samples: list[Timed], timestamp: int, max_delta_ns: int) -> Timed | None:
    timestamps = [sample.timestamp for sample in samples]
    index = bisect.bisect_left(timestamps, timestamp)
    candidates = [samples[i] for i in (index - 1, index) if 0 <= i < len(samples)]
    if not candidates:
        return None
    result = min(candidates, key=lambda sample: abs(sample.timestamp - timestamp))
    return result if abs(result.timestamp - timestamp) <= max_delta_ns else None


def previous(samples: list[Timed], timestamp: int, max_age_ns: int) -> Timed | None:
    timestamps = [sample.timestamp for sample in samples]
    index = bisect.bisect_right(timestamps, timestamp) - 1
    if index < 0:
        return None
    result = samples[index]
    return result if timestamp - result.timestamp <= max_age_ns else None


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
        sample = nearest(images, timestamp, max_delta_ns)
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


def main() -> None:
    parser = argparse.ArgumentParser(description="Convert SO-101 MCAP ROS bags to a LeRobot ACT dataset")
    parser.add_argument("input", type=Path, help="dataset directory containing episode_0000/ directories")
    parser.add_argument("--output", type=Path, help="new LeRobot dataset directory; required unless --dry-run")
    parser.add_argument("--repo-id", default="local/so101_act")
    parser.add_argument("--fps", type=int, default=30,
                        help="fixed training sample rate; default matches the 30 Hz camera, "
                             "drop to 15 to halve dataset size")
    parser.add_argument("--task", default="", help="fallback task when episode sidecar has none")
    parser.add_argument("--episodes", nargs="*", type=int, help="episode indexes to convert")
    parser.add_argument("--max-image-skew-ms", type=float, default=20.0,
                        help="max distance between a sample and its nearest image (30 Hz -> 33 ms period)")
    parser.add_argument("--max-state-skew-ms", type=float, default=20.0,
                        help="max distance between a sample and its nearest joint_states (100 Hz)")
    parser.add_argument("--max-stereo-skew-ms", type=float, default=20.0,
                        help="max timestamp difference between the paired left/right frames")
    parser.add_argument("--max-command-age-ms", type=float, default=40.0)
    parser.add_argument("--camera-source", choices=("auto", "raw", "h264"), default="auto",
                        help="相机输入类型：auto 优先用 H264，其次 raw")
    parser.add_argument("--image-width", type=int, default=1280,
                        help="输出图像宽度，0 表示保持录制分辨率（4K 会很吃内存）")
    parser.add_argument("--image-height", type=int, default=720,
                        help="输出图像高度，0 表示保持录制分辨率")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    if args.fps < 1 or args.fps > 30:
        parser.error("--fps must be between 1 and 30")
    if not args.dry_run and args.output is None:
        parser.error("--output is required unless --dry-run")
    episode_paths = sorted(path for path in args.input.glob("episode_*") if path.is_dir())
    if args.episodes is not None:
        wanted = {f"episode_{item:04d}" for item in args.episodes}
        episode_paths = [path for path in episode_paths if path.name in wanted]
    if not episode_paths:
        parser.error("no episode directories found")
    if args.output and args.output.exists() and not args.dry_run:
        parser.error(f"output already exists: {args.output}")

    image_limit = int(args.max_image_skew_ms * 1_000_000)
    state_limit = int(args.max_state_skew_ms * 1_000_000)
    command_limit = int(args.max_command_age_ms * 1_000_000)
    stereo_limit = int(args.max_stereo_skew_ms * 1_000_000)
    period = round(1_000_000_000 / args.fps)
    image_size = (args.image_width, args.image_height) if args.image_width > 0 and args.image_height > 0 else None
    dataset = None
    reports = []
    try:
        for episode_path in episode_paths:
            streams, videos = read_episode(episode_path, args.camera_source)
            spans = [items[0].timestamp for items in streams.values() if items]
            tails = [items[-1].timestamp for items in streams.values() if items]
            spans += [stamps[0] for stamps in (v.timestamps for v in videos.values()) if stamps]
            tails += [stamps[-1] for stamps in (v.timestamps for v in videos.values()) if stamps]
            start, end = max(spans), min(tails)
            if end <= start:
                raise ValueError(f"{episode_path.name}: streams have no overlapping interval")
            skipped = {"camera1": 0, "camera2": 0, "state": 0, "arm_command": 0, "gripper_command": 0, "stereo_pair": 0}
            for key in ("camera3", "camera4"):
                if key in streams:
                    skipped[key] = 0
            frames = []
            for timestamp in range(start, end + 1, period):
                camera1 = camera_sample(streams["camera1"], videos.get("camera1"), timestamp, image_limit, image_size)
                # 第二目以第一目实际取到的帧为锚点，避免两路各自对采样网格取最近邻时
                # 因为固定的相位差落到相邻帧，凭空产生 33 ms 的左右错位。
                anchor = camera1.timestamp if camera1 is not None else timestamp
                camera2 = camera_sample(streams["camera2"], videos.get("camera2"), anchor, image_limit, image_size)
                state = nearest(streams["state"], timestamp, state_limit)
                arm = previous(streams["arm_command"], timestamp, command_limit)
                gripper = previous(streams["gripper_command"], timestamp, command_limit)
                # 左右目是两条独立 pipeline，没有硬件同步：各自 nearest 到的帧
                # 可能差半帧以上，训练时会把不同时刻的画面当成一对。这里直接丢弃。
                if (camera1 is not None and camera2 is not None
                        and abs(camera1.timestamp - camera2.timestamp) > stereo_limit):
                    skipped["stereo_pair"] += 1
                    continue
                values = {"camera1": camera1, "camera2": camera2, "state": state, "arm_command": arm, "gripper_command": gripper}
                missing = [name for name, value in values.items() if value is None]
                if missing:
                    for name in missing:
                        skipped[name] += 1
                    continue
                action = np.asarray([*arm.value, gripper.value], dtype=np.float32)
                record = {"camera1": camera1.value, "camera2": camera2.value,
                          "state": state.value, "action": action}
                extra_ok = True
                for key in ("camera3", "camera4"):
                    if key not in streams:
                        continue
                    sample = nearest(streams[key], timestamp, image_limit)
                    if sample is None:
                        skipped[key] += 1
                        extra_ok = False
                        break
                    image = cv2.imdecode(np.frombuffer(sample.value, dtype=np.uint8), cv2.IMREAD_COLOR)
                    if image is None:
                        skipped[key] += 1
                        extra_ok = False
                        break
                    if image_size is not None:
                        image = fit_resize(image, image_size)
                    record[key] = image
                if not extra_ok:
                    continue
                frames.append(record)
            for video in videos.values():
                video.close()
            report = {"episode": episode_path.name, "duration_s": round((end - start) / 1e9, 3), "frames": len(frames), "skipped": skipped}
            reports.append(report)
            if not frames:
                continue
            camera_keys = tuple(key for key in ("camera1", "camera2", "camera3", "camera4") if key in frames[0])
            if dataset is None and not args.dry_run:
                assert args.output is not None
                dataset = create_dataset(
                    repo_id=args.repo_id, fps=args.fps, root=args.output,
                    robot_type="so101_follower",
                    features=features({key: frames[0][key].shape for key in camera_keys}),
                    streaming_encoding=True)
            if dataset is not None:
                task = task_for_episode(episode_path, args.task)
                for record in frames:
                    frame = {"observation.state": record["state"], "action": record["action"], "task": task}
                    for key in camera_keys:
                        frame[f"observation.images.{key}"] = cv2.cvtColor(record[key], cv2.COLOR_BGR2RGB)
                    dataset.add_frame(frame)
                dataset.save_episode(parallel_encoding=True)
        if dataset is not None:
            finalize_dataset(dataset)
            dataset = None
        print(json.dumps({"input": str(args.input), "output": str(args.output) if args.output else None, "fps": args.fps, "episodes": reports}, ensure_ascii=False, indent=2))
    except Exception:
        if dataset is not None:
            try:
                dataset.clear_episode_buffer(delete_images=True)
                finalize_dataset(dataset)
            except Exception:
                pass
        if args.output and args.output.exists() and not args.dry_run:
            shutil.rmtree(args.output)
        raise


if __name__ == "__main__":
    main()
