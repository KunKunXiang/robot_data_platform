#!/usr/bin/env python3
"""Build a disposable Studio preview of ROS 2 bags; never alter source recordings.

Numeric parquet and browser-playable videos are a viewing cache, not training data.
Native H264 retains its encoded pictures and capture cadence; other streams use
the rosbag receive clock. Depth is rendered
in metres (0..5 m); the original 16/32-bit values remain exclusively in the bag.
"""
from __future__ import annotations

import argparse
import bisect
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from fractions import Fraction
import json
import math
import os
from pathlib import Path
import re
import shutil
import sys

import av
import cv2
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import rosbag2_py
from rclpy.serialization import deserialize_message
from sensor_msgs.msg import CompressedImage, Image, JointState
from std_msgs.msg import Float64MultiArray

PREVIEW_VERSION = 1
# Bump when per-episode sampling, numeric semantics, or successful video output
# becomes incompatible. Adding diagnostics or fixing rejected episodes is compatible.
EPISODE_CACHE_VERSION = 1
# 相机流比 Episode 起点晚这么多才开始，说明录制开头的订阅匹配没跟上，数据缺失。
START_SKEW_WARNING_NS = 500_000_000
STATE = '/joint_states'
ARM = '/arm_position_controller/commands'
GRIPPER = '/gripper_position_controller/commands'
JOINT_NAMES = ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper']


def emit(message, **kwargs):
    print(json.dumps({'message': message, **kwargs}, ensure_ascii=False), flush=True)


def bag_files(directory):
    return sorted(p for p in directory.iterdir() if p.is_file() and not p.is_symlink()
                  and p.suffix in ('.mcap', '.db3'))


def episodes(root):
    if bag_files(root):
        return [root]
    result = sorted((p for p in root.iterdir() if p.is_dir() and not p.is_symlink()
                     and re.fullmatch(r'episode_\d+', p.name) and bag_files(p)),
                    key=lambda p: int(p.name.split('_')[-1]))
    if not result:
        raise ValueError('没有找到 ROS 2 bag（episode_*/ 中或数据集根目录的 .mcap / .db3）')
    return result


def reader_for(directory, topics=None):
    files = bag_files(directory)
    if not files:
        raise ValueError(f'{directory.name}: 找不到 bag 文件')
    storage = 'mcap' if files[0].suffix == '.mcap' else 'sqlite3'
    # A raw single-file bag also works without metadata.yaml.
    uri = directory if (directory / 'metadata.yaml').is_file() else files[0]
    if len(files) > 1 and not (directory / 'metadata.yaml').is_file():
        raise ValueError(f'{directory.name}: 分片 bag 缺少 metadata.yaml')
    reader = rosbag2_py.SequentialReader()
    reader.open(rosbag2_py.StorageOptions(uri=str(uri), storage_id=storage),
                rosbag2_py.ConverterOptions('cdr', 'cdr'))
    if topics is not None:
        reader.set_filter(rosbag2_py.StorageFilter(topics=list(topics)))
    return reader


def image_topics(topic_types):
    """Prefer recorded H264/raw over duplicate preview streams, retain depth."""
    groups = {}
    for topic, kind in sorted(topic_types.items()):
        if kind not in ('sensor_msgs/msg/Image', 'sensor_msgs/msg/CompressedImage'):
            continue
        parts = topic.strip('/').split('/')
        is_depth = 'depth' in topic.lower()
        camera = next((p for p in parts if re.fullmatch(r'camera\d+', p)), None)
        key = (camera + ('_depth' if is_depth else '')) if camera else re.sub(r'[^a-zA-Z0-9_]', '_', topic.strip('/'))
        rank = 0 if topic.endswith('/image_h264') else 1 if kind.endswith('/Image') else 3 if '/preview/' in topic else 2
        if key not in groups or rank < groups[key][0]:
            groups[key] = (rank, topic, kind)
    return {key: (value[1], value[2]) for key, value in groups.items()}


def raw_image(message):
    enc = message.encoding.lower()
    specs = {'mono8': ('u1', 1), '8uc1': ('u1', 1), 'bgr8': ('u1', 3), 'rgb8': ('u1', 3),
             'bgra8': ('u1', 4), 'rgba8': ('u1', 4), '16uc1': ('u2', 1), 'mono16': ('u2', 1), '32fc1': ('f4', 1)}
    if enc not in specs:
        raise ValueError(f'暂不支持图像编码 {message.encoding}')
    dtype, channels = specs[enc]
    dtype = np.dtype(('>' if message.is_bigendian else '<') + dtype)
    width, height = int(message.width), int(message.height)
    stride = int(message.step) or width * channels * dtype.itemsize
    if width < 1 or height < 1 or stride < width * channels * dtype.itemsize or len(message.data) < height * stride:
        raise ValueError('图像尺寸、步长或数据长度无效')
    image = np.ndarray((height, width, channels), dtype=dtype, buffer=bytes(message.data),
                       strides=(stride, channels * dtype.itemsize, dtype.itemsize)).astype(dtype.newbyteorder('='))
    if enc in ('16uc1', 'mono16', '32fc1'):
        depth = image[:, :, 0].astype(np.float32)
        if enc != '32fc1':
            depth /= 1000.0
        return colorize_depth(depth)
    if enc in ('mono8', '8uc1'):
        return cv2.cvtColor(image, cv2.COLOR_GRAY2BGR)
    conversions = {'rgb8': cv2.COLOR_RGB2BGR, 'bgra8': cv2.COLOR_BGRA2BGR, 'rgba8': cv2.COLOR_RGBA2BGR}
    return cv2.cvtColor(image, conversions[enc]) if enc in conversions else image


def colorize_depth(metres):
    valid = np.isfinite(metres) & (metres > 0)
    scaled = (np.clip(np.nan_to_num(metres, nan=0, posinf=5, neginf=0), 0, 5) * 51).astype(np.uint8)
    image = cv2.applyColorMap(scaled, cv2.COLORMAP_TURBO)
    image[~valid] = 0
    return image


def frames(directory, topic, kind):
    reader = reader_for(directory, [topic])
    codec = None
    pending = deque()
    while reader.has_next():
        _, raw, stamp = reader.read_next()
        if kind == 'sensor_msgs/msg/Image':
            yield int(stamp), raw_image(deserialize_message(raw, Image))
            continue
        msg = deserialize_message(raw, CompressedImage)
        if topic.endswith('/image_h264') or 'h264' in msg.format.lower():
            if codec is None:
                # A recording can begin between keyframes. Ignore undecodable P
                # frames until the first SPS-bearing access unit (repeat headers).
                payload = bytes(msg.data)
                nals = re.split(b'\x00\x00\x00?\x01', payload)
                if not any(nal and nal[0] & 31 == 7 for nal in nals):
                    continue
                codec = av.CodecContext.create('h264', 'r')
            # The platform writes one access unit per message, with B frames disabled.
            packet = av.Packet(bytes(msg.data))
            packet.pts = packet.dts = int(stamp)
            packet.time_base = Fraction(1, 1_000_000_000)
            pending.append(int(stamp))
            for frame in codec.decode(packet):
                fallback = pending.popleft() if pending else int(stamp)
                yield int(frame.pts) if frame.pts is not None else fallback, frame.to_ndarray(format='bgr24')
        else:
            if 'compresseddepth' in msg.format.lower():
                raise ValueError(f'{topic}: compressedDepth 暂不支持，请使用原始 16UC1 / 32FC1 深度话题')
            image = cv2.imdecode(np.frombuffer(msg.data, dtype=np.uint8), cv2.IMREAD_COLOR)
            if image is None:
                raise ValueError(f'{topic}: 无法解码压缩图像')
            yield int(stamp), image
    if codec:
        for frame in codec.decode(None):
            fallback = pending.popleft() if pending else int(stamp)
            yield int(frame.pts) if frame.pts is not None else fallback, frame.to_ndarray(format='bgr24')


def numeric_streams(directory, topic_types):
    result = {}
    selected = [t for t in (STATE, ARM, GRIPPER) if t in topic_types]
    reader = reader_for(directory, selected)
    names = None
    while reader.has_next():
        topic, raw, stamp = reader.read_next()
        if topic == STATE and topic_types[topic] == 'sensor_msgs/msg/JointState':
            msg = deserialize_message(raw, JointState)
            if not msg.position or len(msg.name) != len(msg.position):
                continue
            values = dict(zip(msg.name, msg.position))
            if names is None:
                names = [str(i) for i in range(1, 7)] if all(str(i) in values for i in range(1, 7)) else list(msg.name)
            if any(name not in values for name in names):
                raise ValueError('同一 Episode 中关节名称发生变化')
            value = [float(values[name]) for name in names]
        elif topic in (ARM, GRIPPER) and topic_types[topic] == 'std_msgs/msg/Float64MultiArray':
            value = list(deserialize_message(raw, Float64MultiArray).data)
            if len(value) != (5 if topic == ARM else 1):
                continue
        else:
            continue
        if all(math.isfinite(v) for v in value):
            result.setdefault(topic, []).append((int(stamp), value))
    return result, JOINT_NAMES if names == [str(i) for i in range(1, 7)] else names


def sample(stream, grid, previous=False):
    times = [row[0] for row in stream]
    output = []
    for stamp in grid:
        index = bisect.bisect_right(times, stamp) - 1
        if previous:
            output.append(stream[index][1] if index >= 0 else [float('nan')] * len(stream[0][1]))
        else:
            candidates = [i for i in (index, index + 1) if 0 <= i < len(stream)]
            output.append(stream[min(candidates, key=lambda i: abs(times[i] - stamp))][1])
    return output


def encode_preview(directory, topic, kind, output, grid, fps, target_shape=None):
    source = iter(frames(directory, topic, kind))
    current = next(source, None)
    if current is None:
        raise ValueError(f'{topic}: 没有可解码图像')
    height, width = current[1].shape[:2]
    if target_shape:
        height, width = target_shape[:2]
    else:
        scale = min(1, 960 / width, 540 / height)
        width, height = max(2, int(width * scale) // 2 * 2), max(2, int(height * scale) // 2 * 2)
    output.parent.mkdir(parents=True, exist_ok=True)
    container = av.open(str(output), 'w')
    try:
        stream = container.add_stream('libx264', rate=fps)
        stream.width, stream.height, stream.pix_fmt = width, height, 'yuv420p'
        stream.options = {'preset': 'ultrafast', 'crf': '26', 'tune': 'zerolatency', 'g': str(fps)}
        following = next(source, None)
        for i, stamp in enumerate(grid):
            while following is not None and following[0] <= stamp:
                current, following = following, next(source, None)
            image = cv2.resize(current[1], (width, height), interpolation=cv2.INTER_AREA)
            frame = av.VideoFrame.from_ndarray(image, format='bgr24')
            frame.pts = i
            frame.time_base = Fraction(1, fps)
            for packet in stream.encode(frame):
                container.mux(packet)
        for packet in stream.encode():
            container.mux(packet)
    finally:
        container.close()
        source.close()
    return [height, width, 3]


def remux_h264(directory, topic, output, origin, target_shape=None, warnings=None):
    """Copy original access units into MP4, keeping order and capture intervals.

    No decoder, encoder or fixed-FPS resampling is involved. If the recording
    begins mid-GOP, show its first decodable IDR until the next captured frame.
    A capture-side defect that exchanges the timestamps of two adjacent frames
    is undone here; access unit order is display order, so only the two values
    are swapped and the frames themselves never move.
    """
    import io
    output.parent.mkdir(parents=True, exist_ok=True)
    reader = reader_for(directory, [topic])
    container = None
    previous = None
    stamps = []
    step = 0
    repaired = 0
    clamped = 0
    shape = None
    pixel_format = 'yuv420p'
    try:
        while reader.has_next():
            _, raw, receive_stamp = reader.read_next()
            message = deserialize_message(raw, CompressedImage)
            payload = bytes(message.data)
            nals = re.split(b'\x00\x00\x00?\x01', payload)
            keyframe = any(nal and nal[0] & 31 == 5 for nal in nals)
            capture_stamp = message.header.stamp.sec * 1_000_000_000 + message.header.stamp.nanosec
            # Some third-party cameras use another epoch; fall back to the bag clock.
            if capture_stamp <= 0 or abs(capture_stamp - receive_stamp) > 60_000_000_000:
                capture_stamp = int(receive_stamp)
            # 订阅匹配的瞬间，发布端会把匹配前采集的缓冲帧一次性回灌进来。
            # 这些帧早于 Episode 起点，但不丢：丢掉首个关键帧会让后面一整段
            # 无法解码，它们的 PTS 统一压到起点（见下方 dts 计算）。
            if container is None:
                if not keyframe or not any(nal and nal[0] & 31 == 7 for nal in nals):
                    continue
                with av.open(io.BytesIO(payload), format='h264') as probe:
                    template = probe.streams.video[0]
                    shape = [template.height, template.width, 3]
                    if target_shape and list(target_shape) != shape:
                        raise ValueError(f'{topic}: 原始 H264 分辨率在 Episode 间发生变化')
                    if template.codec_context.format:
                        pixel_format = template.codec_context.format.name
                    container = av.open(str(output), 'w', options={'movflags': '+faststart'})
                    stream = container.add_stream_from_template(template)
                    stream.time_base = Fraction(1, 1_000_000_000)
            if stamps:
                if capture_stamp <= stamps[-1]:
                    # 采集侧的相邻两帧采集时刻偶发互换：码流顺序即显示顺序，
                    # 只把两个时间值换回来，绝不调整帧本身的次序。
                    gap = stamps[-1] - capture_stamp
                    limit = max(1, step) * 3 // 2 if step else 100_000_000
                    if gap and gap <= limit and (len(stamps) < 2 or capture_stamp > stamps[-2]):
                        stamps[-1], capture_stamp = capture_stamp, stamps[-1]
                        if previous is not None:
                            previous.pts = previous.dts = 0 if len(stamps) == 1 else max(1, stamps[-1] - origin)
                        repaired += 1
                    else:
                        capture_stamp = stamps[-1] + max(1, step)
                        clamped += 1
                else:
                    step = capture_stamp - stamps[-1]
            stamps.append(capture_stamp)
            packet = av.Packet(payload)
            # Multiple buffered frames may predate bag reception. Preserve their
            # encoded order and strictly increasing DTS rather than assigning
            # all of them the same 1 ns timestamp and rejecting the episode.
            packet.pts = packet.dts = 0 if previous is None else max(previous.dts + 1, capture_stamp - origin)
            packet.time_base = Fraction(1, 1_000_000_000)
            packet.stream = stream
            packet.is_keyframe = keyframe
            if previous is not None:
                if packet.dts <= previous.dts:
                    raise ValueError(f'{topic}: 原始 H264 时间戳早于 Episode 起点')
                # 相机晚于 Episode 起点开机时，首帧跨度可能超过 32 位；
                # duration 只是描述值，超出范围就交给封装器按 DTS 推导。
                cover = packet.dts - previous.dts
                if cover < 2 ** 31:
                    previous.duration = int(cover)
                container.mux(previous)
            previous = packet
        if previous is None:
            raise ValueError(f'{topic}: bag 中没有包含 SPS/PPS 的完整 H264 关键帧')
        period = int(np.median(np.diff(np.asarray(stamps, dtype=np.int64)))) if len(stamps) > 1 else 33_333_333
        previous.duration = max(1, period)
        container.mux(previous)
    finally:
        if container is not None:
            container.close()
    if warnings is not None:
        if repaired:
            warnings.append(f'{repaired} 处相邻帧采集时刻顺序倒置，已按码流顺序还原')
        if clamped:
            warnings.append(f'{clamped} 处采集时刻无法排序，已按一帧间隔钳制')
    return shape, {
        'video.fps': round(1_000_000_000 / max(1, period)), 'video.codec': 'h264',
        'video.pix_fmt': pixel_format, 'video.is_depth_map': False,
        'stream_copy': True,
    }


def build_episode(directory, root, output, fps, index, progress, hints, offset, tasks):
    """Build one episode and return its metadata.

    Raises ValueError when the bag cannot be previewed; files already written
    are removed so the caller can skip this episode and keep the others.
    """
    written, warnings = [], []
    try:
        reader = reader_for(directory)
        types = {t.name: t.type for t in reader.get_all_topics_and_types()}
        cameras = image_topics(types)
        numeric, names = numeric_streams(directory, types)
        # Obtain receive-time bounds without retaining image payloads in memory.
        starts, ends = [], []
        topics = set(cameras[k][0] for k in cameras) | set(numeric)
        if not topics:
            raise ValueError('没有可预览的图像或关节话题')
        reader = reader_for(directory, topics)
        first_by_topic = {}
        while reader.has_next():
            topic, _, stamp = reader.read_next()
            stamp = int(stamp)
            first_by_topic.setdefault(topic, stamp)
            if not starts:
                starts.append(stamp)
            ends[:] = [stamp]
        if not starts:
            raise ValueError('bag 为空')
        origin, end = starts[0], ends[0]
        streams = {topic: camera for camera, (topic, _) in cameras.items()}
        streams.update({topic: topic.strip('/') for topic in numeric})
        for stream_topic, label in streams.items():
            late = first_by_topic.get(stream_topic, origin) - origin
            if late >= START_SKEW_WARNING_NS:
                warnings.append(f'{label}: 比 Episode 起点晚 {late / 1e9:.1f} 秒才开始收到数据')
        count = max(1, (end - origin) * fps // 1_000_000_000 + 1)
        grid = [origin + i * 1_000_000_000 // fps for i in range(count)]
        sidecar_path = root / f'{directory.name}.json' if directory != root else root / 'episode.json'
        sidecar = json.loads(sidecar_path.read_text()) if sidecar_path.is_file() else {}
        task = str(sidecar.get('task') or 'ROS 2 bag preview')
        columns = {
            'timestamp': pa.array([i / fps for i in range(count)], pa.float32()),
            'frame_index': pa.array(range(count), pa.int64()),
            'episode_index': pa.array([index] * count, pa.int64()),
            'index': pa.array(range(offset, offset + count), pa.int64()),
            'task_index': pa.array([tasks.index(task) if task in tasks else len(tasks)] * count, pa.int64()),
        }
        specs = {}
        if STATE in numeric:
            values = sample(numeric[STATE], grid)
            columns['observation.state'] = pa.array(values, pa.list_(pa.float32(), len(values[0])))
            specs['observation.state'] = {'dtype': 'float32', 'shape': [len(values[0])], 'names': names}
        if ARM in numeric and GRIPPER in numeric:
            arm, grip = sample(numeric[ARM], grid, True), sample(numeric[GRIPPER], grid, True)
            columns['action'] = pa.array([a + g for a, g in zip(arm, grip)], pa.list_(pa.float32(), 6))
            specs['action'] = {'dtype': 'float32', 'shape': [6], 'names': JOINT_NAMES}
        else:
            for topic, key in ((ARM, 'action.arm'), (GRIPPER, 'action.gripper')):
                if topic in numeric:
                    values = sample(numeric[topic], grid, True)
                    columns[key] = pa.array(values, pa.list_(pa.float32(), len(values[0])))
                    specs[key] = {'dtype': 'float32', 'shape': [len(values[0])], 'names': None}
        def camera_preview(camera, topic, kind):
            emit(f'{directory.name}: 生成 {camera} 预览', episode=progress[0], total=progress[1])
            key = f'observation.images.{camera}'
            relative = f'videos/chunk-{index // 1000:03d}/{key}/episode_{index:06d}.mp4'
            video_warnings = []
            # A dataset can contain older JPEG episodes and newly recorded H264.
            # Keep the established JPEG preview dimensions when switching codec.
            hint = hints.get(key, {})
            legacy_preview = bool(hint) and not hint.get('info', {}).get('stream_copy')
            if topic.endswith('/image_h264') and not legacy_preview:
                shape, video_info = remux_h264(directory, topic, output / relative, origin,
                                              hints.get(key, {}).get('shape'), video_warnings)
            else:
                shape = encode_preview(directory, topic, kind, output / relative, grid, fps,
                                       hints.get(key, {}).get('shape'))
                video_info = {'video.fps': fps, 'video.codec': 'h264', 'video.pix_fmt': 'yuv420p', 'video.is_depth_map': False}
            return key, {'dtype': 'video', 'shape': shape, 'names': ['height', 'width', 'channel'],
                         'info': video_info}, [f'{camera}: {warning}' for warning in video_warnings]

        # Separate readers/containers per camera; bounded concurrency keeps USB
        # JPEG decoding off the serial path without accumulating image batches.
        workers = max(1, min(4, int(os.environ.get('ROSBAG_PREVIEW_WORKERS', '2'))))
        for camera in cameras:
            written.append(output / f'videos/chunk-{index // 1000:03d}/observation.images.{camera}/episode_{index:06d}.mp4')
        with ThreadPoolExecutor(max_workers=workers) as executor:
            jobs = [executor.submit(camera_preview, camera, topic, kind)
                    for camera, (topic, kind) in cameras.items()]
            # Collect in source order, making metadata and warnings deterministic.
            # The context waits for all writers before failure cleanup below.
            for job in jobs:
                key, spec, camera_warnings = job.result()
                warnings.extend(camera_warnings)
                specs[key] = spec
        def structure(feature):
            if 'info' not in feature:
                return feature
            return {**feature, 'info': {k: v for k, v in feature['info'].items() if k != 'stream_copy'}}

        for key, spec in specs.items():
            if key in hints and structure(spec) != structure(hints[key]):
                raise ValueError(f'{key} 的结构与其他 Episode 不一致')
        data_path = output / f'data/chunk-{index // 1000:03d}/episode_{index:06d}.parquet'
        data_path.parent.mkdir(parents=True, exist_ok=True)
        written.append(data_path)
        pq.write_table(pa.table(columns), data_path)
    except Exception:
        for path in written:
            path.unlink(missing_ok=True)
        raise
    return {
        'count': count, 'task': task, 'specs': specs, 'warnings': warnings,
        'row': {'episode_index': index, 'length': count, 'tasks': [task]},
        'provenance': {'episode_index': index, 'source_episode': directory.relative_to(root).as_posix(),
                       'source_start_ns': origin, 'source_end_ns': end, 'topics': types,
                       'cameras': {key: value[0] for key, value in cameras.items()}},
    }


def episode_source_files(root, directory):
    files = [p for p in directory.iterdir() if p.is_file() and not p.is_symlink()
             and (p.suffix in ('.mcap', '.db3') or p.name == 'metadata.yaml')]
    sidecar = root / f'{directory.name}.json' if directory != root else root / 'episode.json'
    if sidecar.is_file():
        files.append(sidecar)
    return [[p.relative_to(root).as_posix(), p.stat().st_size, p.stat().st_mtime_ns]
            for p in sorted(files)]


def cached_episode_candidates(root, fps):
    candidates = {}
    base = root / '.lerobot-web/studio-rosbag'
    if not base.is_dir() or base.is_symlink():
        return candidates
    for cache in sorted(base.iterdir(), reverse=True):
        if cache.is_symlink() or not cache.is_dir() or not re.fullmatch(r'[a-f0-9]{64}', cache.name):
            continue
        try:
            info = json.loads((cache / 'meta/info.json').read_text())
            preview = json.loads((cache / 'meta/rosbag_preview.json').read_text())
            if info['fps'] != fps or preview.get('episode_cache_version') != EPISODE_CACHE_VERSION:
                continue
            rows = {row['episode_index']: row for row in
                    map(json.loads, (cache / 'meta/episodes.jsonl').read_text().splitlines())}
            for episode in preview['episodes']:
                if 'source_files' in episode and episode['episode_index'] in rows:
                    candidates.setdefault(episode['source_episode'], []).append(
                        (cache, info, preview, rows[episode['episode_index']], episode))
        except (OSError, KeyError, TypeError, ValueError):
            # A stale or incomplete cache must never prevent reading the source bag.
            continue
    return candidates


def reuse_episode(directory, root, output, index, hints, offset, tasks, candidates):
    source_name = directory.relative_to(root).as_posix()
    signature = episode_source_files(root, directory)
    for cache, info, preview, row, provenance in candidates.get(source_name, []):
        if provenance['source_files'] != signature:
            continue
        written = []
        try:
            old_index = int(row['episode_index'])
            if old_index < 0:
                continue
            def cached_file(relative):
                file = cache / relative
                if not file.is_file() or not file.resolve().is_relative_to(cache.resolve()):
                    raise ValueError('预览缓存文件缺失或越界')
                return file
            table = pq.read_table(cached_file(
                f'data/chunk-{old_index // 1000:03d}/episode_{old_index:06d}.parquet'))
            count = table.num_rows
            if count != row['length'] or count < 1:
                continue
            task = row['tasks'][0]
            numeric_keys = set(table.column_names) - {'timestamp', 'frame_index', 'episode_index', 'index', 'task_index'}
            video_keys = {f'observation.images.{camera}' for camera in provenance['cameras']}
            specs = {key: info['features'][key] for key in numeric_keys | video_keys}
            if any(key in hints and specs[key] != hints[key] for key in specs):
                continue
            videos = {}
            for key in video_keys:
                if not re.fullmatch(r'observation\.images\.[A-Za-z0-9_]+', key):
                    raise ValueError('预览缓存相机名称无效')
                videos[key] = cached_file(
                    f'videos/chunk-{old_index // 1000:03d}/{key}/episode_{old_index:06d}.mp4')
            # Episode insertion/removal changes dense IDs, global row offsets and
            # task indices. Rebase those columns, retaining source timestamps/data.
            task_index = tasks.index(task) if task in tasks else len(tasks)
            for key, values in [('episode_index', [index] * count),
                                ('index', range(offset, offset + count)),
                                ('task_index', [task_index] * count)]:
                table = table.set_column(table.schema.get_field_index(key), key, pa.array(values, pa.int64()))
            for key, source in videos.items():
                target = output / f'videos/chunk-{index // 1000:03d}/{key}/episode_{index:06d}.mp4'
                target.parent.mkdir(parents=True, exist_ok=True)
                written.append(target)
                try:
                    os.link(source, target)
                except OSError:
                    shutil.copyfile(source, target)
            target = output / f'data/chunk-{index // 1000:03d}/episode_{index:06d}.parquet'
            target.parent.mkdir(parents=True, exist_ok=True)
            written.append(target)
            pq.write_table(table, target)
            warnings = [issue['reason'] for issue in preview.get('issues', [])
                        if issue.get('source_episode') == source_name and issue.get('level') == 'warning']
            return {'count': count, 'task': task, 'specs': specs, 'warnings': warnings,
                    'row': {'episode_index': index, 'length': count, 'tasks': [task]},
                    'provenance': {**provenance, 'episode_index': index}, 'reused': True}
        except (OSError, KeyError, IndexError, TypeError, ValueError):
            for file in written:
                file.unlink(missing_ok=True)
    return None


def build(root, output, fps):
    paths = episodes(root)
    source_signatures = {p.relative_to(root).as_posix(): episode_source_files(root, p) for p in paths}
    output.mkdir(parents=True, exist_ok=False)
    meta = output / 'meta'
    meta.mkdir()
    episode_rows, provenance, tasks, issues = [], [], [], []
    feature_specs = {}
    candidates = cached_episode_candidates(root, fps)
    reused = 0
    total = 0
    for index, directory in enumerate(paths):
        emit(f'读取 {directory.name}', episode=index + 1, total=len(paths))
        try:
            episode = reuse_episode(directory, root, output, len(episode_rows), feature_specs, total, tasks, candidates)
            if episode is not None:
                reused += 1
                emit(f'{directory.name}: 复用已有预览', episode=index + 1, total=len(paths))
            else:
                episode = build_episode(directory, root, output, fps, len(episode_rows),
                                        (index + 1, len(paths)), feature_specs, total, tasks)
            episode['provenance']['source_files'] = episode_source_files(root, directory)
        except Exception as error:
            # 单个 Episode 坏掉不影响其余数据：跳过后在预览元数据里列出原因。
            issues.append({'source_episode': directory.relative_to(root).as_posix(),
                           'level': 'error', 'reason': str(error)})
            emit(f'{directory.name}: 跳过（{error}）', episode=index + 1, total=len(paths), error=True)
            continue
        if episode['task'] not in tasks:
            tasks.append(episode['task'])
        feature_specs.update(episode['specs'])
        episode_rows.append(episode['row'])
        provenance.append(episode['provenance'])
        total += episode['count']
        if episode['warnings']:
            issues.append({'source_episode': episode['provenance']['source_episode'],
                           'episode_index': episode['row']['episode_index'], 'level': 'warning',
                           'reason': '；'.join(episode['warnings'])})
    # Keep diagnostics even when every episode fails and the temporary preview
    # directory is removed by the server. This never changes human review status.
    checks = root / '.lerobot-web/preview-checks.json'
    checks.parent.mkdir(parents=True, exist_ok=True)
    temporary = checks.with_name(f'preview-checks.{os.getpid()}.tmp')
    temporary.write_text(json.dumps({'version': 1, 'episodes': {
        name: {'source_files': signature, 'issues': [issue for issue in issues
               if issue['source_episode'] == name]} for name, signature in source_signatures.items()
    }}, ensure_ascii=False, indent=2))
    temporary.replace(checks)
    if not episode_rows:
        raise ValueError('所有 Episode 都无法生成预览：' + '；'.join(
            f"{issue['source_episode']}: {issue['reason']}" for issue in issues))
    for key in ('timestamp', 'frame_index', 'episode_index', 'index', 'task_index'):
        feature_specs[key] = {'dtype': 'float32' if key == 'timestamp' else 'int64', 'shape': [1], 'names': None}
    info = {'codebase_version': 'v2.1', 'robot_type': 'rosbag2', 'source_format': 'rosbag2', 'preview_only': True,
            'total_episodes': len(episode_rows), 'total_frames': total, 'total_tasks': len(tasks),
            'total_videos': sum(len(p['cameras']) for p in provenance), 'total_chunks': math.ceil(len(episode_rows) / 1000),
            'chunks_size': 1000, 'fps': fps, 'splits': {'train': f'0:{len(episode_rows)}'},
            'data_path': 'data/chunk-{episode_chunk:03d}/episode_{episode_index:06d}.parquet',
            'video_path': 'videos/chunk-{episode_chunk:03d}/{video_key}/episode_{episode_index:06d}.mp4',
            'features': feature_specs}
    (meta / 'info.json').write_text(json.dumps(info, ensure_ascii=False))
    (meta / 'episodes.jsonl').write_text(''.join(json.dumps(row, ensure_ascii=False) + '\n' for row in episode_rows))
    (meta / 'tasks.jsonl').write_text(''.join(json.dumps({'task_index': i, 'task': task}, ensure_ascii=False) + '\n' for i, task in enumerate(tasks)))
    (meta / 'rosbag_preview.json').write_text(json.dumps({'version': PREVIEW_VERSION, 'episodes': provenance,
        'episode_cache_version': EPISODE_CACHE_VERSION, 'reused_episodes': reused,
        'issues': issues,
        'depth_display_range_metres': [0, 5], 'sampling': 'bag receive clock; nearest state, previous command; H264 keeps original access units and capture cadence, holding the first decodable IDR before the next frame; other videos hold last image',
        'training_export': False}, ensure_ascii=False, indent=2))
    emit('ROS 2 bag 预览已就绪', episodes=len(episode_rows), frames=total, issues=len(issues))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--input', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--fps', type=int, default=30)
    args = parser.parse_args()
    if not 1 <= args.fps <= 30:
        parser.error('fps must be 1..30')
    build(args.input.resolve(), args.output, args.fps)


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        emit(str(error), error=True)
        sys.exit(1)
