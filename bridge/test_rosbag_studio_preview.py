"""Real ROS serialization/storage/decoder tests. Run in the ROS + data Python environment."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock
import rosbag_studio_preview as preview_module

import av
import cv2
import numpy as np
import pyarrow.parquet as pq
import rosbag2_py
from rclpy.serialization import serialize_message, deserialize_message
from sensor_msgs.msg import CompressedImage, Image, JointState
from std_msgs.msg import Float64MultiArray

from rosbag_studio_preview import build, colorize_depth, raw_image, frames, reader_for, remux_h264

EPOCH = 1_700_000_000_000_000_000


def fixture(directory, storage='mcap', images=True, usb_h264=False):
    writer = rosbag2_py.SequentialWriter()
    writer.open(rosbag2_py.StorageOptions(uri=str(directory), storage_id=storage), rosbag2_py.ConverterOptions('cdr', 'cdr'))
    types = {'/joint_states': 'sensor_msgs/msg/JointState', '/arm_position_controller/commands': 'std_msgs/msg/Float64MultiArray', '/gripper_position_controller/commands': 'std_msgs/msg/Float64MultiArray'}
    if images:
        types.update({'/camera1/image_raw': 'sensor_msgs/msg/Image', '/camera2/image_h264': 'sensor_msgs/msg/CompressedImage',
                      ('/camera3/image_h264' if usb_h264 else '/camera3/image_raw/compressed'): 'sensor_msgs/msg/CompressedImage', '/camera4/depth/image_raw': 'sensor_msgs/msg/Image'})
    for topic, kind in types.items():
        writer.create_topic(rosbag2_py.TopicMetadata(name=topic, type=kind, serialization_format='cdr'))
    codec = av.CodecContext.create('libx264', 'w')
    codec.width, codec.height, codec.pix_fmt = 32, 24, 'yuv420p'
    from fractions import Fraction
    codec.time_base = Fraction(1, 5)
    codec.options = {'preset': 'ultrafast', 'tune': 'zerolatency', 'x264-params': 'repeat-headers=1:bframes=0'}
    for i in range(5):
        stamp = EPOCH + i * 200_000_000
        msg = JointState(name=['6', '3', '1', '5', '2', '4'], position=[float(int(k) + i) for k in ['6', '3', '1', '5', '2', '4']])
        writer.write('/joint_states', serialize_message(msg), stamp)
        if i > 0:
            writer.write('/arm_position_controller/commands', serialize_message(Float64MultiArray(data=[float(i)] * 5)), stamp)
            writer.write('/gripper_position_controller/commands', serialize_message(Float64MultiArray(data=[float(i) + .5])), stamp)
        if images:
            # RGB and depth have independent names and row layouts.
            image = np.full((24, 32, 3), i * 40, np.uint8)
            msg = Image(height=24, width=32, encoding='rgb8', step=96, data=image.tobytes())
            writer.write('/camera1/image_raw', serialize_message(msg), stamp)
            for packet in codec.encode(av.VideoFrame.from_ndarray(image, format='rgb24')):
                msg = CompressedImage(format='h264', data=bytes(packet))
                writer.write('/camera2/image_h264', serialize_message(msg), stamp)
                if usb_h264:
                    writer.write('/camera3/image_h264', serialize_message(msg), stamp)
            encoded = cv2.imencode('.jpg', image)[1].tobytes()
            if not usb_h264:
                writer.write('/camera3/image_raw/compressed', serialize_message(CompressedImage(format='jpeg', data=encoded)), stamp)
            depth = np.full((24, 32), 1000 * i, dtype='<u2')
            msg = Image(height=24, width=32, encoding='16UC1', step=64, data=depth.tobytes())
            writer.write('/camera4/depth/image_raw', serialize_message(msg), stamp)
    del writer


def hashes(root):
    return {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest() for p in root.rglob('*') if p.is_file() and '.lerobot-web' not in p.relative_to(root).parts}


class PreviewTests(unittest.TestCase):
    def test_jpeg_and_h264_usb_episodes_can_share_a_dataset(self):
        for h264_first in (False, True):
            with self.subTest(h264_first=h264_first), tempfile.TemporaryDirectory() as folder:
                root = Path(folder) / 'dataset'; root.mkdir()
                fixture(root / 'episode_0000', usb_h264=h264_first)
                fixture(root / 'episode_0001', usb_h264=not h264_first)
                output = Path(folder) / 'view'
                build(root, output, 5)
                info = json.loads((output / 'meta/info.json').read_text())
                self.assertEqual(info['total_episodes'], 2)
                self.assertEqual(info['total_videos'], 8)
                preview = json.loads((output / 'meta/rosbag_preview.json').read_text())
                self.assertFalse(any(issue['level'] == 'error' for issue in preview['issues']))

    def test_parallel_preview_preserves_frames_and_timestamps(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'dataset'
            root.mkdir()
            directory = root / 'episode_0000'
            fixture(directory)
            results = []
            for workers in ('1', '2'):
                output = Path(tmp) / workers
                with mock.patch.dict('os.environ', {'ROSBAG_PREVIEW_WORKERS': workers}):
                    result = preview_module.build_episode(directory, root, output, 30, 0, (1, 1), {}, 0, [])
                signatures = {}
                for video in output.rglob('*.mp4'):
                    with av.open(str(video)) as container:
                        signatures[video.relative_to(output).as_posix()] = [
                            (float(frame.pts * frame.time_base), hashlib.sha256(frame.to_ndarray(format='rgb24').tobytes()).hexdigest())
                            for frame in container.decode(video=0)]
                results.append((result, signatures))
            self.assertEqual(results[0], results[1])

    def test_preview_diagnostics_feed_catalog_and_expire_on_source_changes(self):
        from dataset_catalog import dataset_detail, dataset_quality
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'dataset'
            root.mkdir()
            directory = root / 'episode_0007'
            fixture(directory)
            self.assertFalse(dataset_detail(root)['episodes'][0]['quality']['checked'])
            with mock.patch.object(preview_module, 'build_episode', side_effect=ValueError('camera2: 无法解码')):
                with self.assertRaisesRegex(ValueError, '所有 Episode'):
                    build(root, Path(tmp) / 'failed', 30)
            detail = dataset_detail(root)['episodes'][0]
            self.assertEqual(detail['episode'], 7)
            self.assertEqual(detail['quality']['flags'][0]['level'], 'error')
            self.assertIn('camera2', detail['quality']['flags'][0]['label'])
            self.assertEqual(dataset_quality(root)['summary']['errors'], 1)
            (root / 'episode_0007.json').write_text('{"task":"changed"}')
            self.assertFalse(dataset_detail(root)['episodes'][0]['quality']['checked'])
            build(root, Path(tmp) / 'ready', 30)
            quality = dataset_detail(root)['episodes'][0]['quality']
            self.assertTrue(quality['checked'])
            self.assertEqual(quality['flags'], [])
            self.assertTrue(dataset_quality(root)['summary']['passed'])

    def test_episode_cache_reuses_videos_and_rebases_inserted_episode(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / 'dataset'; root.mkdir()
            fixture(root / 'episode_0001'); fixture(root / 'episode_0002')
            (root / 'episode_0001.json').write_text(json.dumps({'task': 'old task'}))
            (root / 'episode_0002.json').write_text(json.dumps({'task': 'old task'}))
            base = root / '.lerobot-web/studio-rosbag'
            old = base / ('a' * 64)
            build(root, old, 15)
            fixture(root / 'episode_0000')
            (root / 'episode_0000.json').write_text(json.dumps({'task': 'new first task'}))
            output = base / ('b' * 64)
            with mock.patch.object(preview_module, 'build_episode', wraps=preview_module.build_episode) as rebuilt:
                build(root, output, 15)
            self.assertEqual([call.args[0].name for call in rebuilt.call_args_list], ['episode_0000'])
            meta = json.loads((output / 'meta/rosbag_preview.json').read_text())
            self.assertEqual(meta['reused_episodes'], 2)
            table = pq.read_table(output / 'data/chunk-000/episode_000001.parquet').to_pydict()
            self.assertEqual(table['episode_index'], [1] * 13)
            self.assertEqual(table['index'], list(range(13, 26)))
            self.assertEqual(table['task_index'], [1] * 13)
            old_video = old / 'videos/chunk-000/observation.images.camera2/episode_000000.mp4'
            new_video = output / 'videos/chunk-000/observation.images.camera2/episode_000001.mp4'
            self.assertEqual(old_video.stat().st_ino, new_video.stat().st_ino)
            self.assertEqual(old_video.read_bytes(), new_video.read_bytes())
            # A changed task sidecar invalidates only that source episode.
            (root / 'episode_0001.json').write_text(json.dumps({'task': 'changed task'}))
            next_output = base / ('c' * 64)
            with mock.patch.object(preview_module, 'build_episode', wraps=preview_module.build_episode) as rebuilt:
                build(root, next_output, 15)
            self.assertEqual([call.args[0].name for call in rebuilt.call_args_list], ['episode_0001'])
            self.assertEqual(json.loads((next_output / 'meta/rosbag_preview.json').read_text())['reused_episodes'], 2)

    def test_missing_cached_video_falls_back_to_source(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / 'dataset'; root.mkdir()
            fixture(root / 'episode_0000')
            base = root / '.lerobot-web/studio-rosbag'
            old = base / ('a' * 64); build(root, old, 15)
            next((old / 'videos').rglob('*.mp4')).unlink()
            output = base / ('b' * 64)
            with mock.patch.object(preview_module, 'build_episode', wraps=preview_module.build_episode) as rebuilt:
                build(root, output, 15)
            self.assertEqual(rebuilt.call_count, 1)
            self.assertEqual(json.loads((output / 'meta/rosbag_preview.json').read_text())['reused_episodes'], 0)
            self.assertEqual(len(list((output / 'videos').rglob('*.mp4'))), 4)

    def test_h264_buffered_frames_before_bag_start_are_preserved(self):
        with tempfile.TemporaryDirectory() as folder:
            original = Path(folder) / 'original'; fixture(original)
            bag = Path(folder) / 'buffered'
            writer = rosbag2_py.SequentialWriter()
            writer.open(rosbag2_py.StorageOptions(uri=str(bag), storage_id='mcap'), rosbag2_py.ConverterOptions('cdr', 'cdr'))
            writer.create_topic(rosbag2_py.TopicMetadata(name='/camera2/image_h264', type='sensor_msgs/msg/CompressedImage', serialization_format='cdr'))
            source = reader_for(original, ['/camera2/image_h264'])
            for i, delta in enumerate([-100_000_000, -60_000_000, -30_000_000, 0, 40_000_000]):
                _, raw, _ = source.read_next()
                message = deserialize_message(raw, CompressedImage)
                capture = EPOCH + delta
                message.header.stamp.sec = capture // 1_000_000_000
                message.header.stamp.nanosec = capture % 1_000_000_000
                writer.write('/camera2/image_h264', serialize_message(message), EPOCH + i * 200_000_000)
            del writer
            output = Path(folder) / 'native.mp4'
            remux_h264(bag, '/camera2/image_h264', output, EPOCH)
            with av.open(str(output)) as container:
                decoded = list(container.decode(video=0))
            reference = list(frames(original, '/camera2/image_h264', 'sensor_msgs/msg/CompressedImage'))
            self.assertEqual(len(decoded), 5)
            stamps = [frame.pts for frame in decoded]
            self.assertTrue(all(b > a for a, b in zip(stamps, stamps[1:])))
            for actual, (_, expected) in zip(decoded, reference):
                np.testing.assert_array_equal(actual.to_ndarray(format='bgr24'), expected)

    def test_mcap_multicamera_depth_and_numeric_alignment(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / 'dataset'; root.mkdir()
            fixture(root / 'episode_0007')
            (root / 'episode_0007.json').write_text(json.dumps({'task': 'pick object'}))
            before = hashes(root)
            output = Path(folder) / 'view'
            build(root, output, 15)
            self.assertEqual(hashes(root), before)
            info = json.loads((output / 'meta/info.json').read_text())
            self.assertTrue(info['preview_only'])
            self.assertEqual(info['total_videos'], 4)
            self.assertEqual(info['total_frames'], 13)
            table = pq.read_table(output / 'data/chunk-000/episode_000000.parquet').to_pydict()
            self.assertEqual(table['observation.state'][0], [1., 2., 3., 4., 5., 6.])
            self.assertTrue(np.isnan(table['action'][0]).all())
            self.assertEqual(table['action'][3], [1., 1., 1., 1., 1., 1.5])
            self.assertAlmostEqual(table['timestamp'][-1], .8, places=6)
            for file in (output / 'videos').rglob('*.mp4'):
                with av.open(str(file)) as video:
                    decoded = list(video.decode(video=0))
                    if 'camera2' in str(file):
                        # H264 must keep all original pictures, without making up
                        # frames to match the numeric preview's 15 FPS grid.
                        originals = list(frames(root / 'episode_0007', '/camera2/image_h264', 'sensor_msgs/msg/CompressedImage'))
                        self.assertEqual(len(decoded), len(originals))
                        for actual, (_, expected) in zip(decoded, originals):
                            np.testing.assert_array_equal(actual.to_ndarray(format='bgr24'), expected)
                        self.assertTrue(info['features']['observation.images.camera2']['info']['stream_copy'])
                    else:
                        self.assertEqual(len(decoded), 13)
                    self.assertLessEqual(decoded[0].width, 960)
                    if 'camera4_depth' in str(file):
                        self.assertLess(np.mean(decoded[0].to_ndarray(format='bgr24')), 3)
                        self.assertGreater(np.mean(decoded[-1].to_ndarray(format='bgr24')), 20)
            source = json.loads((output / 'meta/rosbag_preview.json').read_text())
            self.assertEqual(source['episodes'][0]['source_episode'], 'episode_0007')
            self.assertEqual(source['episodes'][0]['source_start_ns'], EPOCH)

    def test_h264_preserves_capture_timing_and_frame_order(self):
        with tempfile.TemporaryDirectory() as folder:
            original = Path(folder) / 'original'
            fixture(original)
            bag = Path(folder) / 'delayed'
            writer = rosbag2_py.SequentialWriter()
            writer.open(rosbag2_py.StorageOptions(uri=str(bag), storage_id='mcap'), rosbag2_py.ConverterOptions('cdr', 'cdr'))
            writer.create_topic(rosbag2_py.TopicMetadata(name='/camera2/image_h264', type='sensor_msgs/msg/CompressedImage', serialization_format='cdr'))
            source = reader_for(original, ['/camera2/image_h264'])
            capture_times = [0, 30_000_000, 70_000_000, 120_000_000, 150_000_000]
            i = 0
            while source.has_next():
                _, raw, _ = source.read_next()
                message = deserialize_message(raw, CompressedImage)
                capture = EPOCH + capture_times[i]
                message.header.stamp.sec = capture // 1_000_000_000
                message.header.stamp.nanosec = capture % 1_000_000_000
                writer.write('/camera2/image_h264', serialize_message(message), EPOCH + i * 200_000_000 + 10_000_000)
                i += 1
            del writer
            output = Path(folder) / 'native.mp4'
            _, metadata = remux_h264(bag, '/camera2/image_h264', output, EPOCH)
            self.assertTrue(metadata['stream_copy'])
            reference = list(frames(original, '/camera2/image_h264', 'sensor_msgs/msg/CompressedImage'))
            with av.open(str(output)) as container:
                decoded = list(container.decode(video=0))
            self.assertEqual(len(decoded), 5)
            np.testing.assert_allclose([float(frame.pts * frame.time_base) for frame in decoded], np.array(capture_times) / 1e9, atol=1e-7)
            for actual, (_, expected) in zip(decoded, reference):
                np.testing.assert_array_equal(actual.to_ndarray(format='bgr24'), expected)

    def test_h264_swapped_capture_timestamps_are_restored(self):
        # 采集侧偶发把相邻两帧的采集时刻互换；预览必须还原数值而不是放弃整包。
        with tempfile.TemporaryDirectory() as folder:
            original = Path(folder) / 'original'
            fixture(original)
            bag = Path(folder) / 'swapped'
            writer = rosbag2_py.SequentialWriter()
            writer.open(rosbag2_py.StorageOptions(uri=str(bag), storage_id='mcap'), rosbag2_py.ConverterOptions('cdr', 'cdr'))
            writer.create_topic(rosbag2_py.TopicMetadata(name='/camera2/image_h264', type='sensor_msgs/msg/CompressedImage', serialization_format='cdr'))
            source = reader_for(original, ['/camera2/image_h264'])
            recorded = [0, 30_000_000, 120_000_000, 70_000_000, 150_000_000]
            i = 0
            while source.has_next():
                _, raw, _ = source.read_next()
                message = deserialize_message(raw, CompressedImage)
                capture = EPOCH + recorded[i]
                message.header.stamp.sec = capture // 1_000_000_000
                message.header.stamp.nanosec = capture % 1_000_000_000
                writer.write('/camera2/image_h264', serialize_message(message), EPOCH + i * 200_000_000 + 10_000_000)
                i += 1
            del writer
            output = Path(folder) / 'native.mp4'
            warnings = []
            _, metadata = remux_h264(bag, '/camera2/image_h264', output, EPOCH, warnings=warnings)
            self.assertTrue(metadata['stream_copy'])
            with av.open(str(output)) as container:
                decoded = list(container.decode(video=0))
            self.assertEqual(len(decoded), 5)
            np.testing.assert_allclose(
                [float(frame.pts * frame.time_base) for frame in decoded],
                np.array([0, 30, 70, 120, 150]) / 1e3, atol=1e-7)
            self.assertTrue(any('顺序倒置' in warning for warning in warnings))

    def test_h264_frames_before_episode_start_do_not_abort(self):
        # 订阅匹配瞬间发布端会回灌匹配前采集的缓冲帧，它们的 header 早于 Episode
        # 起点；预览不能因此放弃整段，时间戳必须仍严格递增。
        with tempfile.TemporaryDirectory() as folder:
            original = Path(folder) / 'original'
            fixture(original)
            bag = Path(folder) / 'early'
            writer = rosbag2_py.SequentialWriter()
            writer.open(rosbag2_py.StorageOptions(uri=str(bag), storage_id='mcap'), rosbag2_py.ConverterOptions('cdr', 'cdr'))
            writer.create_topic(rosbag2_py.TopicMetadata(name='/camera2/image_h264', type='sensor_msgs/msg/CompressedImage', serialization_format='cdr'))
            source = reader_for(original, ['/camera2/image_h264'])
            i = 0
            while source.has_next():
                _, raw, _ = source.read_next()
                message = deserialize_message(raw, CompressedImage)
                capture = EPOCH - 400_000_000 + i * 33_000_000  # 全部早于 Episode 起点
                message.header.stamp.sec = capture // 1_000_000_000
                message.header.stamp.nanosec = capture % 1_000_000_000
                writer.write('/camera2/image_h264', serialize_message(message), EPOCH + i * 20_000_000)
                i += 1
            del writer
            output = Path(folder) / 'early.mp4'
            warnings = []
            remux_h264(bag, '/camera2/image_h264', output, EPOCH, None, warnings)
            self.assertEqual(warnings, [])
            with av.open(str(output)) as container:
                stamps = [float(frame.pts * frame.time_base) for frame in container.demux(video=0) if frame.pts is not None]
            self.assertEqual(len(stamps), 5)
            self.assertTrue(all(b > a for a, b in zip(stamps, stamps[1:])), stamps)
            # 全部压在起点附近，不会把视频整体推后。
            self.assertLess(max(stamps), 1e-6)

    def test_late_camera_start_is_reported(self):
        # 每个 Episode 都新起 rosbag2，各话题订阅匹配完成时刻不同；晚到的话题要点名。
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / 'dataset'; root.mkdir()
            bag = root / 'episode_0000'
            writer = rosbag2_py.SequentialWriter()
            writer.open(rosbag2_py.StorageOptions(uri=str(bag), storage_id='mcap'), rosbag2_py.ConverterOptions('cdr', 'cdr'))
            for topic, kind in (('/joint_states', 'sensor_msgs/msg/JointState'), ('/camera1/image_raw', 'sensor_msgs/msg/Image')):
                writer.create_topic(rosbag2_py.TopicMetadata(name=topic, type=kind, serialization_format='cdr'))
            image = np.full((24, 32, 3), 10, np.uint8)
            for i in range(15):
                stamp = EPOCH + i * 100_000_000
                writer.write('/joint_states', serialize_message(JointState(name=['1'], position=[float(i)])), stamp)
                if i >= 6:  # 相机比 Episode 起点晚 0.6 秒才开始有数据
                    writer.write('/camera1/image_raw', serialize_message(
                        Image(height=24, width=32, encoding='rgb8', step=96, data=image.tobytes())), stamp)
            del writer
            output = Path(folder) / 'view'
            build(root, output, 10)
            source = json.loads((output / 'meta/rosbag_preview.json').read_text())
            warnings = [issue for issue in source['issues'] if issue['level'] == 'warning']
            self.assertEqual(len(warnings), 1)
            self.assertIn('camera1', warnings[0]['reason'])
            self.assertIn('晚 0.6 秒', warnings[0]['reason'])

    def test_broken_episode_is_skipped_and_reported(self):
        # 一个 Episode 坏掉时，其余数据照常生成，坏的那段列在 issues 里，
        # 已经写出的半成品文件也必须清掉。
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / 'dataset'; root.mkdir()
            fixture(root / 'episode_0000')
            fixture(root / 'episode_0001')
            broken = root / 'episode_0002'
            writer = rosbag2_py.SequentialWriter()
            writer.open(rosbag2_py.StorageOptions(uri=str(broken), storage_id='mcap'), rosbag2_py.ConverterOptions('cdr', 'cdr'))
            for topic in ('/camera1/image_raw', '/camera2/image_raw'):
                writer.create_topic(rosbag2_py.TopicMetadata(name=topic, type='sensor_msgs/msg/Image', serialization_format='cdr'))
            image = np.full((24, 32, 3), 10, np.uint8)
            writer.write('/camera1/image_raw', serialize_message(
                Image(height=24, width=32, encoding='rgb8', step=96, data=image.tobytes())), EPOCH)
            # 第二路相机用了不支持的编码：第一路的预览已经生成后才会失败。
            writer.write('/camera2/image_raw', serialize_message(
                Image(height=24, width=32, encoding='yuv422', step=96, data=image.tobytes())), EPOCH)
            del writer
            output = Path(folder) / 'view'
            build(root, output, 15)
            info = json.loads((output / 'meta/info.json').read_text())
            self.assertEqual(info['total_episodes'], 2)
            self.assertEqual(info['splits'], {'train': '0:2'})
            rows = [json.loads(line) for line in (output / 'meta/episodes.jsonl').read_text().splitlines()]
            self.assertEqual([row['episode_index'] for row in rows], [0, 1])
            self.assertTrue((output / 'data/chunk-000/episode_000001.parquet').is_file())
            self.assertFalse((output / 'data/chunk-000/episode_000002.parquet').exists())
            self.assertEqual(len(list((output / 'videos').rglob('*.mp4'))), 8)
            self.assertFalse(list((output / 'videos').rglob('episode_000002.mp4')))
            source = json.loads((output / 'meta/rosbag_preview.json').read_text())
            self.assertEqual(len(source['episodes']), 2)
            errors = [issue for issue in source['issues'] if issue['level'] == 'error']
            self.assertEqual([issue['source_episode'] for issue in errors], ['episode_0002'])
            self.assertIn('暂不支持图像编码 yuv422', errors[0]['reason'])

    def test_sqlite_root_and_joint_only(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / 'bag'
            fixture(root, 'sqlite3', images=False)
            build(root, Path(folder) / 'view', 15)
            info = json.loads((Path(folder) / 'view/meta/info.json').read_text())
            self.assertEqual(info['total_episodes'], 1)
            self.assertEqual(info['total_videos'], 0)
            self.assertIn('observation.state', info['features'])

    def test_raw_depth_float_big_endian_and_padding(self):
        # Positive 1m/5m map identically for 16UC1 and 32FC1; invalid values are black.
        values = np.array([[1., 5., float('nan')], [0., -1., float('inf')]], dtype='>f4')
        padded = b''.join(row.tobytes() + b'\0' * 4 for row in values)
        msg = Image(height=2, width=3, encoding='32FC1', is_bigendian=1, step=16, data=padded)
        actual = raw_image(msg)
        np.testing.assert_array_equal(actual, colorize_depth(values.astype('float32')))
        self.assertFalse(actual[1].any())
        self.assertFalse(actual[0, 2].any())

    def test_no_action_when_commands_missing(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / 'bag'
            writer = rosbag2_py.SequentialWriter()
            writer.open(rosbag2_py.StorageOptions(uri=str(root), storage_id='mcap'), rosbag2_py.ConverterOptions('cdr', 'cdr'))
            writer.create_topic(rosbag2_py.TopicMetadata(name='/joint_states', type='sensor_msgs/msg/JointState', serialization_format='cdr'))
            writer.write('/joint_states', serialize_message(JointState(name=['joint'], position=[1.])), EPOCH)
            del writer
            build(root, Path(folder) / 'view', 15)
            info = json.loads((Path(folder) / 'view/meta/info.json').read_text())
            self.assertNotIn('action', info['features'])
            self.assertEqual(info['total_frames'], 1)


if __name__ == '__main__':
    unittest.main()
