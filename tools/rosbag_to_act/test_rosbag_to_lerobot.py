"""Real MCAP/LeRobot conversion tests; run in the ROS + LeRobot environment."""
from fractions import Fraction
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import av
import cv2
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq
import rosbag2_py
from rclpy.serialization import serialize_message
from sensor_msgs.msg import CompressedImage, Image, JointState
from std_msgs.msg import Float64MultiArray

sys.path.insert(0, str(Path(__file__).resolve().parent))
import rosbag_to_lerobot as converter
from conversion_support import encode_video_worker

EPOCH = 1_700_000_000_000_000_000
PERIOD = 33_333_333


def stamp(message, value):
    message.header.stamp.sec, message.header.stamp.nanosec = divmod(value, 1_000_000_000)
    return message


def fixture(path, h264=True, usb_h264=False):
    writer = rosbag2_py.SequentialWriter()
    writer.open(rosbag2_py.StorageOptions(uri=str(path), storage_id='mcap'),
                rosbag2_py.ConverterOptions('cdr', 'cdr'))
    image_topic = 'image_h264' if h264 else 'image_raw'
    image_type = 'sensor_msgs/msg/CompressedImage' if h264 else 'sensor_msgs/msg/Image'
    topics = {f'/camera{i}/{image_topic}': image_type for i in (1, 2)}
    topics.update({'/camera3/image_raw/compressed': 'sensor_msgs/msg/CompressedImage',
                   '/camera4/image_raw/compressed': 'sensor_msgs/msg/CompressedImage',
                   '/joint_states': 'sensor_msgs/msg/JointState',
                   '/arm_position_controller/commands': 'std_msgs/msg/Float64MultiArray',
                   '/gripper_position_controller/commands': 'std_msgs/msg/Float64MultiArray'})
    if usb_h264:
        topics.update({f'/camera{i}/image_h264': 'sensor_msgs/msg/CompressedImage' for i in (3, 4)})
    for topic, kind in topics.items():
        writer.create_topic(rosbag2_py.TopicMetadata(name=topic, type=kind, serialization_format='cdr'))
    codec = av.CodecContext.create('libx264', 'w')
    codec.width, codec.height, codec.pix_fmt = 128, 72, 'yuv420p'
    codec.time_base = Fraction(1, 30)
    codec.options = {'preset': 'ultrafast', 'tune': 'zerolatency',
                     'x264-params': 'repeat-headers=1:bframes=0:keyint=3:scenecut=0'}
    for i in range(12):
        t = EPOCH + i * PERIOD
        values = [float(j) + i / 100 for j in (6, 3, 1, 5, 2, 4)]
        state = stamp(JointState(name=['6', '3', '1', '5', '2', '4'], position=values), t)
        writer.write('/joint_states', serialize_message(state), t + 100_000)
        writer.write('/arm_position_controller/commands', serialize_message(Float64MultiArray(data=[10. + i] * 5)), t - 1_000_000)
        writer.write('/gripper_position_controller/commands', serialize_message(Float64MultiArray(data=[.5])), t - 1_000_000)
        image = np.full((72, 128, 3), 20 + i * 10, np.uint8)
        packet = bytes(next(iter(codec.encode(av.VideoFrame.from_ndarray(image, format='rgb24')))))
        for camera in (1, 2):
            if h264:
                # Start mid-GOP. Source time differs from receive time by 55ms.
                if i == 0:
                    continue
                message = CompressedImage(format='h264', data=packet)
            else:
                message = Image(height=72, width=128, encoding='rgb8', step=384, data=image.tobytes())
            message = stamp(message, t + (camera - 1) * 5_000_000)
            writer.write(f'/camera{camera}/{image_topic}', serialize_message(message), t + 55_000_000)
        message = stamp(CompressedImage(format='jpeg', data=cv2.imencode('.jpg', image)[1].tobytes()), t)
        for camera in (3, 4):
            writer.write(f'/camera{camera}/image_raw/compressed', serialize_message(message), t + 500_000)
            if usb_h264 and i > 0:
                encoded = stamp(CompressedImage(format='h264', data=packet), t)
                writer.write(f'/camera{camera}/image_h264', serialize_message(encoded), t + 55_000_000)
    del writer


class ConverterTests(unittest.TestCase):
    def test_four_h264_cameras_preserve_frames_and_skip_only_initial_gop(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'source'; root.mkdir()
            bag = root / 'episode_0000'
            fixture(bag, usb_h264=True)
            streams, videos = converter.read_episode(bag, decoder_threads=1)
            try:
                self.assertEqual(set(videos), {'camera1', 'camera2', 'camera3', 'camera4'})
                self.assertEqual(streams['camera3'], [])  # Prefer H264 to duplicate JPEG.
                self.assertEqual(streams['camera4'], [])
                args = converter.parse_args([str(root), '--dry-run', '--image-width', '0', '--image-height', '0'])
                report = {}
                records = list(converter.episode_records(streams, videos, args, report))
                self.assertTrue(records)
                for record in records:
                    for camera in range(1, 5):
                        self.assertEqual(record[f'observation.images.camera{camera}'].shape, (72, 128, 3))
                self.assertEqual(report['dropped_initial_h264_frames'], {f'camera{i}': 2 for i in range(1, 5)})
                for video in videos.values():
                    video.close()
            finally:
                for video in videos.values():
                    video.close(validate=False)

    def test_source_clock_and_causal_command_selection(self):
        message = stamp(JointState(), EPOCH)
        self.assertEqual(converter.message_timestamp(message, EPOCH + 55_000_000, 'header'), EPOCH)
        with self.assertRaises(ValueError):
            converter.message_timestamp(JointState(), EPOCH, 'header')
        self.assertEqual(converter.message_timestamp(JointState(), EPOCH, 'received'), EPOCH)
        samples = [converter.Timed(100, 'past'), converter.Timed(110, 'future')]
        self.assertEqual(converter.select_sample(samples, [100, 110], 109, 20, True).value, 'past')
        self.assertIsNone(converter.select_sample(samples, [100, 110], 90, 20, True))

    def test_cpu_conversion_resume_and_safe_failures(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'source'; root.mkdir()
            fixture(root / 'episode_0000', usb_h264=True)
            fixture(root / 'episode_0001')
            output = Path(tmp) / 'converted'
            base = [str(root), '--output', str(output), '--repo-id', 'local/test-rgb',
                    '--task', 'Pick bread', '--image-width', '128', '--image-height', '72',
                    '--image-writer-threads', '2', '--decoder-threads', '2', '--opencv-threads', '1',
                    '--encoder-threads', '1', '--limit-frames', '3']
            converter.main(base + ['--episodes', '0'])
            first_info = json.loads((output / 'meta/info.json').read_text())
            self.assertEqual(first_info['total_frames'], 3)
            converter.main(base + ['--resume'])
            info = json.loads((output / 'meta/info.json').read_text())
            self.assertEqual((info['total_episodes'], info['total_frames']), (2, 6))
            self.assertFalse(any('depth' in key for key in info['features']))
            rows = [row for file in output.glob('data/**/*.parquet') for row in pq.read_table(file).to_pylist()]
            self.assertTrue(all(np.isfinite(row['action']).all() and len(row['action']) == 6 for row in rows))
            np.testing.assert_allclose(rows[0]['observation.state'], [1.03, 2.03, 3.03, 4.03, 5.03, 6.03])
            self.assertEqual(rows[0]['action'][:5], [13.] * 5)
            report = json.loads((output / 'meta/conversion_report.json').read_text())['episodes']
            self.assertEqual(report[0]['dropped_initial_h264_frames'], {f'camera{i}': 2 for i in range(1, 5)})
            self.assertEqual(report[1]['dropped_initial_h264_frames'], {'camera1': 2, 'camera2': 2})
            self.assertLessEqual(report[0]['max_stereo_skew_ms'], 5.01)
            for key in (f'observation.images.camera{i}' for i in (1, 2, 3, 4)):
                decoded = 0
                for file in (output / 'videos' / key).glob('**/*.mp4'):
                    with av.open(str(file)) as video:
                        frames = list(video.decode(video=0)); decoded += len(frames)
                        self.assertTrue(all((frame.width, frame.height) == (128, 72) for frame in frames))
                self.assertEqual(decoded, 6)
            from lerobot.datasets.lerobot_dataset import LeRobotDataset
            dataset = LeRobotDataset('local/test-rgb', root=output, video_backend='pyav')
            self.assertEqual(tuple(dataset[3]['observation.images.camera1'].shape), (3, 72, 128))
            # Changing alignment must fail without deleting committed files.
            with self.assertRaisesRegex(ValueError, 'Resume configuration changed'):
                converter.main(base + ['--resume', '--timestamp-source', 'received'])
            self.assertTrue((output / 'meta/info.json').exists())
            # A partial save must not be silently appended to/truncated.
            file = next(output.glob('data/**/*.parquet'))
            table = pq.read_table(file); bad = table.to_pylist()[0]; bad['episode_index'] = 99
            pq.write_table(pa.Table.from_pylist(table.to_pylist() + [bad], schema=table.schema), file)
            with self.assertRaisesRegex(ValueError, 'Uncommitted episode data'):
                converter.main(base + ['--resume'])

    def test_raw_dry_run_is_read_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'source'; root.mkdir()
            fixture(root / 'episode_0000', h264=False)
            before = {p.relative_to(root): p.stat().st_size for p in root.rglob('*') if p.is_file()}
            output = Path(tmp) / 'never-created'
            converter.main([str(root), '--dry-run', '--output', str(output), '--limit-frames', '2'])
            self.assertFalse(output.exists())
            self.assertEqual(before, {p.relative_to(root): p.stat().st_size for p in root.rglob('*') if p.is_file()})

    @unittest.skipUnless(os.environ.get('RUN_NVENC_TESTS') == '1', 'requires NVIDIA NVENC')
    def test_gpu_resume_after_cpu_and_parallel_camera_decode(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'source'; root.mkdir()
            fixture(root / 'episode_0000')
            fixture(root / 'episode_0001')
            output = Path(tmp) / 'converted'
            base = [str(root), '--output', str(output), '--repo-id', 'local/test-gpu',
                    '--task', 'Pick bread', '--image-width', '320', '--image-height', '180',
                    '--image-writer-threads', '2', '--decoder-threads', '2', '--opencv-threads', '1',
                    '--encoder-threads', '1', '--limit-frames', '3']
            converter.main(base + ['--episodes', '0'])
            converter.main(base + ['--resume', '--gpu-encode'])
            from lerobot.datasets.lerobot_dataset import LeRobotDataset
            dataset = LeRobotDataset('local/test-gpu', root=output, video_backend='pyav')
            for index in (0, 2, 3, 5):
                row = dataset[index]
                for camera in range(1, 5):
                    self.assertEqual(tuple(row[f'observation.images.camera{camera}'].shape), (3, 180, 320))
            for camera in range(1, 5):
                count = 0
                for file in (output / 'videos' / f'observation.images.camera{camera}').glob('**/*.mp4'):
                    with av.open(str(file)) as video:
                        count += sum(1 for _ in video.decode(video=0))
                self.assertEqual(count, 6)
            self.assertEqual(json.loads((output / 'meta/encoding_history.json').read_text())[-1]['encoder'], 'h264_nvenc')

    def test_encoder_failure_keeps_temporary_images(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'meta').mkdir()
            (root / 'meta/conversion_config.json').write_text(json.dumps({'encoding': {'encoder': 'h264_nvenc', 'quality': 23, 'threads': 1}}))
            from lerobot.datasets.utils import DEFAULT_IMAGE_PATH
            path = root / DEFAULT_IMAGE_PATH.format(image_key='observation.images.camera1', episode_index=0, frame_index=0)
            path.parent.mkdir(parents=True)
            from PIL import Image as PILImage
            PILImage.fromarray(np.zeros((72, 128, 3), np.uint8)).save(path)
            with patch('conversion_support.subprocess.run', return_value=subprocess.CompletedProcess([], 1, '', 'driver failed')):
                with self.assertRaisesRegex(RuntimeError, 'driver failed'):
                    encode_video_worker('observation.images.camera1', 0, root, 30)
            self.assertTrue(path.exists())


if __name__ == '__main__':
    unittest.main()
