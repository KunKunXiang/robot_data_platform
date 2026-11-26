#!/usr/bin/env python3
"""Verify integrity of a converted LeRobot v2.1 dataset."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from fractions import Fraction
from pathlib import Path

import numpy as np
import pyarrow.parquet as pq


def read_jsonl(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines() if line.strip()]


def probe_video(task: tuple[Path, int, int, int, int]) -> str | None:
    path, expected_frames, expected_w, expected_h, expected_fps = task
    if not path.is_file():
        return f'Missing video: {path}'
    result = subprocess.run(
        ['ffprobe', '-v', 'error', '-select_streams', 'v:0',
         '-show_entries', 'stream=nb_frames,width,height,avg_frame_rate',
         '-of', 'json', str(path)],
        capture_output=True, text=True,
    )
    if result.returncode != 0:
        return f'ffprobe failed for {path}: {result.stderr.strip()}'
    streams = json.loads(result.stdout).get('streams', [])
    if not streams:
        return f'No video stream in {path}'
    s = streams[0]
    if (int(s['nb_frames']), int(s['width']), int(s['height'])) != (expected_frames, expected_w, expected_h):
        return (f'Video mismatch {path}: got ({s["nb_frames"]}, {s["width"]}x{s["height"]}), '
                f'expected ({expected_frames}, {expected_w}x{expected_h})')
    if Fraction(s['avg_frame_rate']) != expected_fps:
        return f'FPS mismatch {path}: got {s["avg_frame_rate"]}, expected {expected_fps}'
    return None


def main() -> None:
    parser = argparse.ArgumentParser(description='Verify a LeRobot v2.1 dataset')
    parser.add_argument('dataset_dir', type=Path)
    parser.add_argument('--repo-id', default='local/dataset')
    parser.add_argument('--skip-video-probe', action='store_true')
    parser.add_argument('--skip-lerobot-load', action='store_true')
    parser.add_argument('--probe-workers', type=int, default=8)
    args = parser.parse_args()

    root = args.dataset_dir.resolve()
    info = json.loads((root / 'meta/info.json').read_text(encoding='utf-8'))
    if info.get('codebase_version') != 'v2.1':
        raise SystemExit(f'Expected codebase_version=v2.1, got {info.get("codebase_version")}')

    episodes = read_jsonl(root / 'meta/episodes.jsonl')
    stats = read_jsonl(root / 'meta/episodes_stats.jsonl')
    tasks = read_jsonl(root / 'meta/tasks.jsonl')
    report_path = root / 'meta/conversion_report.json'
    reports = json.loads(report_path.read_text(encoding='utf-8'))['episodes'] if report_path.is_file() else None

    total_episodes = info['total_episodes']
    total_frames = info['total_frames']
    fps = info['fps']
    chunks_size = int(info.get('chunks_size', 1000))
    video_features = {k: v for k, v in info['features'].items() if v['dtype'] == 'video'}

    assert len(episodes) == total_episodes, f'episodes.jsonl count {len(episodes)} != {total_episodes}'
    assert len(stats) == total_episodes, f'episodes_stats.jsonl count {len(stats)} != {total_episodes}'
    assert len(tasks) == info['total_tasks'], f'tasks.jsonl count {len(tasks)} != {info["total_tasks"]}'
    if reports is not None:
        assert len(reports) == total_episodes, f'conversion_report count {len(reports)} != {total_episodes}'

    probe_tasks: list[tuple[Path, int, int, int, int]] = []
    offset = 0
    for idx, (ep, st) in enumerate(zip(episodes, stats, strict=True)):
        assert ep['episode_index'] == idx, f'episode_index mismatch at {idx}: {ep}'
        assert st['episode_index'] == idx, f'stats episode_index mismatch at {idx}'
        length = int(ep['length'])
        chunk = idx // chunks_size
        pq_path = root / info['data_path'].format(episode_chunk=chunk, episode_index=idx)
        assert pq_path.is_file(), f'Missing parquet: {pq_path}'
        table = pq.read_table(pq_path)
        assert table.num_rows == length, f'Row count mismatch in {pq_path}: {table.num_rows} != {length}'

        ep_indices = table['episode_index'].to_numpy()
        assert np.all(ep_indices == idx), f'Bad episode_index in {pq_path}'
        global_indices = table['index'].to_numpy()
        expected_indices = np.arange(offset, offset + length, dtype=np.int64)
        assert np.array_equal(global_indices, expected_indices), (
            f'Non-contiguous index in {pq_path}: got {global_indices[0]}..{global_indices[-1]}, '
            f'expected {offset}..{offset + length - 1}'
        )
        for col in ('observation.state', 'action'):
            arr = np.asarray(table[col].to_pylist(), dtype=np.float32)
            assert np.isfinite(arr).all(), f'Non-finite values in {col} of {pq_path}'

        s_ep = st['stats']['episode_index']
        s_idx = st['stats']['index']
        assert int(s_ep['min'][0]) == idx and int(s_ep['max'][0]) == idx, f'Bad episode_index stats at {idx}'
        assert int(s_idx['min'][0]) == offset and int(s_idx['max'][0]) == offset + length - 1, (
            f'Bad index stats at {idx}: {s_idx}'
        )

        for key, feat in video_features.items():
            h, w, _ = feat['shape']
            vp = root / info['video_path'].format(episode_chunk=chunk, video_key=key, episode_index=idx)
            probe_tasks.append((vp, length, int(w), int(h), int(fps)))

        offset += length

    assert offset == total_frames, f'Sum of episode lengths {offset} != total_frames {total_frames}'
    print(f'Parquet & metadata OK: episodes={total_episodes}, frames={total_frames}, tasks={len(tasks)}')

    if not args.skip_video_probe:
        with ThreadPoolExecutor(max_workers=args.probe_workers) as pool:
            errors = [err for err in pool.map(probe_video, probe_tasks) if err is not None]
        if errors:
            for err in errors[:20]:
                print('ERROR:', err, file=sys.stderr)
            raise SystemExit(f'{len(errors)} video verification error(s)')
        print(f'Video ffprobe OK: {len(probe_tasks)} videos verified')

    if not args.skip_lerobot_load:
        import torch
        from lerobot.datasets.lerobot_dataset import LeRobotDataset

        # datasets>=4 returns a Column object instead of a list of Tensors when indexing a column;
        # wrap torch.stack temporarily so LeRobot v2.1 can be instantiated under datasets>=4.
        orig_stack = torch.stack

        def _compat_stack(tensors, *s_args, **s_kwargs):
            if not isinstance(tensors, (list, tuple)):
                tensors = list(tensors)
            return orig_stack(tensors, *s_args, **s_kwargs)

        torch.stack = _compat_stack
        try:
            ds = LeRobotDataset(repo_id=args.repo_id, root=root)
            assert len(ds) == total_frames, f'LeRobotDataset len {len(ds)} != {total_frames}'
            assert ds.num_episodes == total_episodes, f'LeRobotDataset episodes {ds.num_episodes} != {total_episodes}'
            first = ds[0]
            last = ds[len(ds) - 1]
            for key in video_features:
                assert key in first and key in last, f'Missing video key {key} in sample'
            print(f'LeRobotDataset v2.1 load OK: len={len(ds)}, first/last sample decoded cleanly')
        finally:
            torch.stack = orig_stack

    print('VERIFY_OK')


if __name__ == '__main__':
    main()
