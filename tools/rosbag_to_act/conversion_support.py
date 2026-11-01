"""Checkpoint and external encoder support for the RGB-only bag converter."""
from __future__ import annotations

from contextlib import contextmanager
from fractions import Fraction
import importlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
from typing import Any

import numpy as np
from PIL import Image


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    temporary.replace(path)


def encode_video_worker(video_key: str, episode_index: int, root: Path, fps: int,
                        video_encoder=None, encoder_threads=None) -> Path:
    """LeRobot 0.4/0.5 worker signature; run one ffmpeg process per camera.

    Parameters are read from disk so multiprocessing spawn and fork behave alike.
    PNGs are retained on failure; only verified outputs replace temporary images.
    """
    from lerobot.datasets.utils import DEFAULT_IMAGE_PATH

    root = Path(root)
    options = json.loads((root / 'meta/conversion_config.json').read_text())['encoding']
    directory = (root / DEFAULT_IMAGE_PATH.format(
        image_key=video_key, episode_index=episode_index, frame_index=0)).parent
    images = sorted(directory.glob('frame-*.png'))
    if not images or [p.name for p in images] != [f'frame-{i:06d}.png' for i in range(len(images))]:
        raise ValueError(f'Missing or noncontiguous PNG frames: {directory}')
    with Image.open(images[0]) as image:
        width, height = image.size
    temporary = Path(tempfile.mkdtemp(prefix='bag-encode-', dir=root))
    output = temporary / f'{video_key}.mp4'
    command = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-threads', '2',
               '-framerate', str(fps), '-i', str(directory / 'frame-%06d.png'),
               '-frames:v', str(len(images)), '-an', '-c:v', options['encoder']]
    if options['encoder'] == 'h264_nvenc':
        command += ['-preset', 'p4', '-rc', 'vbr', '-cq', str(options['quality']), '-b:v', '0']
    else:
        command += ['-preset', 'fast', '-crf', str(options['quality']),
                    '-threads', str(options['threads'])]
    command += ['-g', '2', '-bf', '0', '-pix_fmt', 'yuv420p',
                '-movflags', '+faststart', '-y', str(output)]
    started = time.monotonic()
    try:
        result = subprocess.run(command, capture_output=True, text=True)
        if result.returncode:
            raise RuntimeError(f"{options['encoder']} failed for {video_key}: {result.stderr[-3000:]}")
        result = subprocess.run([
            'ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries',
            'stream=nb_frames,width,height,avg_frame_rate', '-of', 'json', str(output),
        ], capture_output=True, text=True, check=True)
        info = json.loads(result.stdout)['streams'][0]
        if (int(info['nb_frames']), info['width'], info['height']) != (len(images), width, height):
            raise ValueError(f'Encoded frame count/dimensions mismatch: {info}')
        if Fraction(info['avg_frame_rate']) != fps:
            raise ValueError(f'Encoded frame rate mismatch: {info}')
    except BaseException:
        shutil.rmtree(temporary, ignore_errors=True)
        raise
    shutil.rmtree(directory)
    print(f"{options['encoder']} {video_key}: {len(images)} frames in "
          f'{time.monotonic() - started:.2f}s', flush=True)
    return output


@contextmanager
def configured_encoders():
    """Keep version-specific worker replacement local to this CLI invocation.

    LeRobot 0.4 owns this worker in lerobot_dataset; 0.5 moved it to
    dataset_writer. Streaming encoding is explicitly disabled by the caller.
    """
    replacements = []
    try:
        for name in ('lerobot.datasets.lerobot_dataset', 'lerobot.datasets.dataset_writer'):
            try:
                module = importlib.import_module(name)
            except ModuleNotFoundError as error:
                if error.name == name:
                    continue
                raise
            if callable(getattr(module, '_encode_video_worker', None)):
                replacements.append((module, module._encode_video_worker))
                module._encode_video_worker = encode_video_worker
        if not replacements:
            raise RuntimeError('Unsupported LeRobot writer API; expected 0.4 or 0.5 encoder workers')
        yield
    finally:
        for module, original in replacements:
            module._encode_video_worker = original


def require_encoder(encoder: str) -> None:
    """Verify the actual driver/encoder, not just ffmpeg's advertised codecs."""
    command = ['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=size=640x360:rate=30',
               '-frames:v', '1', '-an', '-c:v', encoder, '-threads', '1',
               '-pix_fmt', 'yuv420p', '-f', 'null', '-']
    for executable in ('ffmpeg', 'ffprobe'):
        if shutil.which(executable) is None:
            raise ValueError(f'{executable} must be installed')
    result = subprocess.run(command, capture_output=True, text=True)
    if result.returncode:
        raise ValueError(f'{encoder} is unavailable: {result.stderr[-2000:]}')


def load_checkpoint(output: Path, sources: list[Path], config: dict) -> tuple[list[dict], int]:
    """Validate a completed-episode checkpoint before changing any output files.

    Interruption during frame collection is recoverable. A partially committed
    save is refused rather than truncating user data or guessing video offsets.
    """
    import pyarrow.parquet as pq
    from lerobot.datasets.compute_stats import aggregate_stats
    from lerobot.datasets.utils import write_stats

    saved_config = json.loads((output / 'meta/conversion_config.json').read_text())
    for key in ('input', 'fps', 'image_size', 'camera_source', 'timestamp_source',
                'image_limit_ns', 'state_limit_ns', 'command_limit_ns', 'stereo_limit_ns',
                'task', 'limit_frames'):
        if saved_config.get(key) != config.get(key):
            raise ValueError(f'Resume configuration changed: {key}')
    info = json.loads((output / 'meta/info.json').read_text())
    reports = json.loads((output / 'meta/conversion_report.json').read_text())['episodes']
    rows = []
    for path in sorted(output.glob('meta/episodes/**/*.parquet')):
        rows.extend(pq.read_table(path).to_pylist())
    rows.sort(key=lambda row: row['episode_index'])
    count = info['total_episodes']
    if len(rows) != count or len(reports) != count or [r['episode_index'] for r in rows] != list(range(count)):
        raise ValueError('Incomplete checkpoint: episode metadata and conversion report disagree')
    if [r['episode'] for r in reports] != [p.name for p in sources[:count]]:
        raise ValueError('Resume source episode ordering changed')
    if sum(row['length'] for row in rows) != info['total_frames']:
        raise ValueError('Incomplete checkpoint: frame counts disagree')
    data_counts: dict[int, int] = {}
    for path in sorted(output.glob('data/**/*.parquet')):
        for value in pq.read_table(path, columns=['episode_index'])['episode_index'].to_pylist():
            data_counts[value] = data_counts.get(value, 0) + 1
    if data_counts != {row['episode_index']: row['length'] for row in rows}:
        raise ValueError('Uncommitted episode data detected; resume cannot safely overwrite a partial save')
    # Validate video lengths against saved offsets, including orphan tail frames.
    expected_videos: dict[Path, int] = {}
    for row in rows:
        for key, feature in info['features'].items():
            if feature['dtype'] != 'video':
                continue
            path = output / info['video_path'].format(
                video_key=key, chunk_index=row[f'videos/{key}/chunk_index'],
                file_index=row[f'videos/{key}/file_index'])
            expected_videos[path] = max(expected_videos.get(path, 0), round(row[f'videos/{key}/to_timestamp'] * info['fps']))
    for path, frames in expected_videos.items():
        result = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v:0',
                                 '-show_entries', 'stream=nb_frames', '-of', 'json', str(path)],
                                capture_output=True, text=True, check=True)
        if int(json.loads(result.stdout)['streams'][0]['nb_frames']) != frames:
            raise ValueError(f'Video length differs from checkpoint metadata: {path}')
    per_episode = []
    for row in rows:
        stats: dict[str, dict] = {}
        for key, value in row.items():
            if key.startswith('stats/'):
                feature, stat = key[6:].rsplit('/', 1)
                stats.setdefault(feature, {})[stat] = np.asarray(value)
        per_episode.append(stats)
    if per_episode:
        write_stats(aggregate_stats(per_episode), output)
    # Only the next episode's uncommitted PNGs may be discarded.
    for directory in (output / 'images').glob(f'*/episode-{count:06d}'):
        shutil.rmtree(directory)
    return reports, info['total_frames']
