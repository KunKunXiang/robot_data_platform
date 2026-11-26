import json
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from fractions import Fraction
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import rosbag_to_lerobot as converter
from lerobot.datasets import image_writer
from lerobot.datasets.lerobot_dataset import LeRobotDataset
from lerobot.datasets.utils import write_info

original_add_frame = LeRobotDataset.add_frame
original_save_episode = LeRobotDataset.save_episode
original_get_image_file_path = LeRobotDataset._get_image_file_path
TEMP_IMAGE_ROOT = Path(os.environ['LEROBOT_TEMP_IMAGE_ROOT']) if os.environ.get('LEROBOT_TEMP_IMAGE_ROOT') else None


def _get_image_file_path(self, episode_index, image_key, frame_index):
    path = original_get_image_file_path(self, episode_index, image_key, frame_index)
    if TEMP_IMAGE_ROOT is None:
        return path
    return TEMP_IMAGE_ROOT / self.root.name / path.relative_to(self.root)


def add_frame(self, frame, task=None, timestamp=None):
    if task is None:
        frame = frame.copy()
        task = frame.pop('task')
    return original_add_frame(self, frame, task=task, timestamp=timestamp)


def save_episode(self, episode_data=None, parallel_encoding=False):
    return original_save_episode(self, episode_data=episode_data)


def encode_episode_videos(self, episode_index):
    started = time.monotonic()

    def encode(key):
        video_path = self.root / self.meta.get_video_file_path(episode_index, key)
        if video_path.is_file():
            return None
        image_dir = self._get_image_file_path(episode_index=episode_index, image_key=key, frame_index=0).parent
        images = sorted(image_dir.glob('frame_*.png'))
        if not images or [p.name for p in images] != [f'frame_{i:06d}.png' for i in range(len(images))]:
            raise ValueError(f'Missing or noncontiguous PNG frames: {image_dir}')
        with Image.open(images[0]) as image:
            width, height = image.size
        video_path.parent.mkdir(parents=True, exist_ok=True)
        temporary = video_path.with_name(video_path.stem + '.tmp.mp4')
        command = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-threads', '2',
                   '-framerate', str(self.fps), '-i', str(image_dir / 'frame_%06d.png'),
                   '-frames:v', str(len(images)), '-an', '-c:v', 'h264_nvenc',
                   '-preset', 'p4', '-rc', 'vbr', '-cq', '23', '-b:v', '0',
                   '-g', '2', '-bf', '0', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
                   '-y', str(temporary)]
        result = subprocess.run(command, capture_output=True, text=True)
        if result.returncode:
            raise RuntimeError(f'h264_nvenc failed for {key}: {result.stderr[-3000:]}')
        result = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0',
                                 '-show_entries', 'stream=nb_frames,width,height,avg_frame_rate',
                                 '-of', 'json', str(temporary)], capture_output=True, text=True, check=True)
        info = json.loads(result.stdout)['streams'][0]
        if (int(info['nb_frames']), info['width'], info['height']) != (len(images), width, height):
            raise ValueError(f'Encoded frame count/dimensions mismatch: {info}')
        if Fraction(info['avg_frame_rate']) != self.fps:
            raise ValueError(f'Encoded frame rate mismatch: {info}')
        temporary.replace(video_path)
        return image_dir

    with ThreadPoolExecutor(max_workers=len(self.meta.video_keys)) as pool:
        image_dirs = list(pool.map(encode, self.meta.video_keys))
    for image_dir in image_dirs:
        if image_dir is not None:
            for image in image_dir.glob('frame_*.png'):
                image.unlink()
            image_dir.rmdir()
    if self.meta.video_keys and episode_index == 0:
        self.meta.update_video_info()
        write_info(self.meta.info, self.meta.root)
    print(f'NVENC episode {episode_index}: {len(self.meta.video_keys)} cameras in {time.monotonic() - started:.2f}s', flush=True)


def write_image_uncompressed(image, fpath):
    try:
        if isinstance(image, image_writer.np.ndarray):
            img = image_writer.image_array_to_pil_image(image)
        elif isinstance(image, image_writer.PIL.Image.Image):
            img = image
        else:
            raise TypeError(f'Unsupported image type: {type(image)}')
        img.save(fpath, compress_level=0)
    except Exception as e:
        print(f'Error writing image {fpath}: {e}')


image_writer.write_image = write_image_uncompressed
LeRobotDataset._get_image_file_path = _get_image_file_path
LeRobotDataset.add_frame = add_frame
LeRobotDataset.save_episode = save_episode
LeRobotDataset.encode_episode_videos = encode_episode_videos
converter.configured_encoders = nullcontext
converter.task_for_episode = lambda path, fallback: fallback
converter.main()
