#!/usr/bin/env python3
"""Create a separate motion-gated temporal-depth dataset from embedded uint16 PNGs.

RGB videos are linked without modification. Depth PNGs, their statistics, and
the depth-preview video are regenerated. Source files are never opened to write.
Currently requires one complete data Parquet per episode and fixed-FPS RGB.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import time

import av
import cv2
import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'bridge'))
from temporal_depth import TemporalDepthFilter

DEPTH = 'observation.images.depth'
PREVIEW = 'observation.images.depth_preview'
RGB = 'observation.images.camera1'
PATCHES = {'right_tray': (1150, 430), 'left_tray': (440, 360),
           'table': (660, 300), 'bread': (690, 480)}


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def sha256(path):
    digest = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(1024*1024), b''):
            digest.update(block)
    return digest.hexdigest()


class Histogram:
    def __init__(self, channels=1, bins=65536, scale=1):
        self.hist = np.zeros((channels, bins), np.uint64)
        self.scale = scale
        self.frames = 0

    def update(self, image):
        if image.ndim == 2:
            histogram = np.bincount(image.ravel(), minlength=self.hist.shape[1])
            histogram[0] = 0
            self.hist[0] += histogram.astype(np.uint64)
        else:
            for c in range(3):
                h = cv2.calcHist([image], [c], None, [256], [0, 256])
                self.hist[c] += h.ravel().astype(np.uint64)
        self.frames += 1

    def stats(self):
        values = np.arange(self.hist.shape[1], dtype=np.float64) / self.scale
        result = {key: [] for key in ['min', 'max', 'mean', 'std', 'q01', 'q10', 'q50', 'q90', 'q99']}
        for h in self.hist:
            count = int(h.sum())
            if not count:
                for v in result.values():
                    v.append([[0.]])
                continue
            used = np.flatnonzero(h)
            mean = float(np.dot(values, h) / count)
            result['min'].append([[float(values[used[0]])]])
            result['max'].append([[float(values[used[-1]])]])
            result['mean'].append([[mean]])
            result['std'].append([[float(np.sqrt(max(0, np.dot(values*values, h)/count - mean*mean)))]])
            cumulative = np.cumsum(h)
            for key, q in [('q01',.01),('q10',.1),('q50',.5),('q90',.9),('q99',.99)]:
                result[key].append([[float(values[np.searchsorted(cumulative, q*(count-1)+1)])]])
        result['count'] = [int(self.hist[0].sum()) if self.hist.shape[0] == 1 else self.frames]
        return result

    def add(self, other):
        self.hist += other.hist
        self.frames += other.frames


class Video:
    def __init__(self, path, width, height, fps):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.path = path
        self.container = av.open(str(path), 'w')
        self.stream = self.container.add_stream('libx264', rate=fps)
        self.stream.width, self.stream.height = width, height
        self.stream.pix_fmt = 'yuv420p'
        self.stream.options = {'crf':'18', 'preset':'fast', 'threads':'2'}
        self.count = 0

    def write(self, rgb, pts=None):
        if pts is not None and pts != self.count:
            raise ValueError('Preview episode timestamps are not contiguous')
        frame = av.VideoFrame.from_ndarray(rgb, format='rgb24')
        frame.pts = self.count
        for packet in self.stream.encode(frame):
            self.container.mux(packet)
        self.count += 1

    def close(self):
        for packet in self.stream.encode():
            self.container.mux(packet)
        self.container.close()


def rgb_frames(path, start, length, fps):
    with av.open(str(path)) as container:
        stream = container.streams.video[0]
        container.seek(int(start / stream.time_base), stream=stream)
        index = 0
        for frame in container.decode(stream):
            actual = float(frame.pts * frame.time_base)
            if actual < start - .25/fps:
                continue
            expected = start + index/fps
            if abs(actual - expected) > .25/fps:
                raise ValueError(f'RGB/depth frame alignment failed: {actual} versus {expected}')
            yield frame.to_ndarray(format='rgb24')
            index += 1
            if index == length:
                return
        raise ValueError('RGB video ended before episode depth')


def metrics(samples):
    report = {}
    for name in PATCHES:
        report[name] = {}
        for kind in ['raw', 'filtered']:
            values = np.array([s[name][kind] for s in samples], dtype=float)
            report[name][kind] = {
                'min_mm': float(values.min()), 'max_mm': float(values.max()),
                'std_mm': float(values.std()),
                'adjacent_step_p90_mm': float(np.percentile(np.abs(np.diff(values)),90)) if len(values)>1 else 0,
            }
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--evaluate', type=int, default=0, metavar='FRAMES', help='Only evaluate first episode; no dataset metadata is published')
    args = parser.parse_args()
    cv2.setNumThreads(2)
    source, output = args.source.resolve(), args.output.resolve()
    if source == output or source in output.parents:
        raise ValueError('Output must be separate from the source dataset')
    if output.exists():
        raise FileExistsError(f'Output already exists: {output}')
    info = json.loads((source/'meta/info.json').read_text())
    if info['features'][DEPTH]['info'].get('depth_unit') != 'mm':
        raise ValueError('This tool requires uint16 millimeter depth')
    fps = info['fps']
    episode_tables = {p.relative_to(source): pq.read_table(p) for p in sorted((source/'meta/episodes').rglob('*.parquet'))}
    episode_rows = {p: table.to_pylist() for p,table in episode_tables.items()}
    episodes = sorted([r for rows in episode_rows.values() for r in rows], key=lambda r:r['episode_index'])
    if len(episodes) != info['total_episodes']:
        raise ValueError('Episode count mismatch')
    files = [source/info['data_path'].format(chunk_index=r['data/chunk_index'], file_index=r['data/file_index']) for r in episodes]
    if len(set(files)) != len(files):
        raise ValueError('Shared data Parquet between episodes is not yet supported')
    source_hashes = {str(p.relative_to(source)): sha256(p) for p in files}
    output.mkdir(parents=True)
    if not args.evaluate:
        shutil.copytree(source/'meta', output/'meta')
        # Copy/link only referenced RGB files; omit abandoned conversion files.
        for row in episodes:
            for key, feature in info['features'].items():
                if feature['dtype'] != 'video' or key == PREVIEW:
                    continue
                relative = Path(info['video_path'].format(video_key=key, chunk_index=row[f'videos/{key}/chunk_index'], file_index=row[f'videos/{key}/file_index']))
                destination = output/relative
                if not destination.exists():
                    destination.parent.mkdir(parents=True, exist_ok=True)
                    try:
                        os.link(source/relative, destination)
                    except OSError:
                        shutil.copy2(source/relative, destination)
    filter_ = TemporalDepthFilter()
    all_depth_stats, all_preview_stats = Histogram(), Histogram(3, 256, 255)
    preview_videos = {}
    comparison = Video(output/'validation/temporal-comparison.mp4', 1920, 360, fps)
    config_range = info['features'][DEPTH]['info'].get('preview_range_m', [.5,.9])
    low, high = np.array(config_range)*1000
    stops = np.array([[144,12,0],[253,141,9],[201,221,52],[31,150,139],[13,8,135]])
    native = np.arange(65536)
    palette = np.stack([np.interp(native, np.linspace(low,high,5), stops[:,c]) for c in range(3)], axis=1).round().astype(np.uint8)
    palette[0] = 0
    total = 0
    samples = []
    eligible_sum = moving_sum = pixel_count = 0
    moving_changed = invalid_changed = 0
    max_motion = -1
    started = time.monotonic()
    try:
        for row, path in zip(episodes,files):
            ep = row['episode_index']
            filter_.reset()
            parquet = pq.ParquetFile(path)
            if parquet.metadata.num_rows != row['length']:
                raise ValueError('Episode must occupy one complete data Parquet')
            rgb_path = source/info['video_path'].format(video_key=RGB, chunk_index=row[f'videos/{RGB}/chunk_index'], file_index=row[f'videos/{RGB}/file_index'])
            pictures = rgb_frames(rgb_path, row[f'videos/{RGB}/from_timestamp'], row['length'], fps)
            writer = None
            if not args.evaluate:
                relative = path.relative_to(source)
                (output/relative).parent.mkdir(parents=True, exist_ok=True)
                writer = pq.ParquetWriter(output/relative, parquet.schema_arrow, compression='zstd')
                preview_relative = Path(info['video_path'].format(video_key=PREVIEW, chunk_index=row[f'videos/{PREVIEW}/chunk_index'], file_index=row[f'videos/{PREVIEW}/file_index']))
                if preview_relative not in preview_videos:
                    shape = info['features'][DEPTH]['shape']
                    preview_videos[preview_relative] = Video(output/preview_relative, shape[1], shape[0], fps)
                preview = preview_videos[preview_relative]
            depth_stats, preview_stats = Histogram(), Histogram(3, 256, 255)
            frame_index = 0
            try:
                for batch in parquet.iter_batches(batch_size=8):
                    columns = batch.to_pydict()
                    values = []
                    for i, entry in enumerate(columns[DEPTH]):
                        if columns['episode_index'][i] != ep or columns['frame_index'][i] != frame_index:
                            raise ValueError('Episode depth frame order mismatch')
                        raw = cv2.imdecode(np.frombuffer(entry['bytes'], np.uint8), -1)
                        rgb = next(pictures)
                        filtered, flags = filter_.update(raw, rgb, columns['timestamp'][i])
                        invalid_changed += int(np.count_nonzero((filtered==0) != (raw==0)))
                        moving_changed += int(np.count_nonzero(filtered[flags['moving']] != raw[flags['moving']]))
                        eligible_sum += int(flags['eligible'].sum())
                        moving_sum += int(flags['moving'].sum())
                        pixel_count += raw.size
                        rendered = palette[filtered]
                        if ep == 0 and frame_index < 180:
                            sample = {}
                            for name,(x,y) in PATCHES.items():
                                sample[name] = {'raw':float(np.median(raw[y-10:y+11,x-10:x+11])),
                                                'filtered':float(np.median(filtered[y-10:y+11,x-10:x+11]))}
                            samples.append(sample)
                        panels = []
                        for image, label in [(rgb,'RGB'),(palette[raw],'Raw depth'),(rendered,'Temporal depth')]:
                            panel = cv2.resize(image, (640,360), interpolation=cv2.INTER_AREA)
                            cv2.rectangle(panel,(0,0),(640,30),(0,0,0),-1)
                            cv2.putText(panel, f'{label} | ep {ep} frame {frame_index}', (10,22),cv2.FONT_HERSHEY_SIMPLEX,.55,(255,255,255),1)
                            panels.append(panel)
                        combined = np.hstack(panels)
                        comparison.write(combined)
                        motion = float(flags['moving'].mean())
                        if motion > max_motion:
                            max_motion = motion
                            cv2.imwrite(str(output/'validation/motion-comparison.jpg'),cv2.cvtColor(combined,cv2.COLOR_RGB2BGR))
                        if ep == 0 and frame_index == 90:
                            cv2.imwrite(str(output/'validation/static-comparison.jpg'),cv2.cvtColor(combined,cv2.COLOR_RGB2BGR))
                        if writer:
                            success, encoded = cv2.imencode('.png', filtered, [cv2.IMWRITE_PNG_COMPRESSION,3])
                            if not success:
                                raise RuntimeError('PNG encoding failed')
                            values.append({'bytes':encoded.tobytes(), 'path':None})
                            preview.write(rendered, round(row[f'videos/{PREVIEW}/from_timestamp']*fps)+frame_index)
                            depth_stats.update(filtered)
                            preview_stats.update(rendered)
                        frame_index += 1
                        total += 1
                        if total % 150 == 0:
                            print(f'{total}/{info["total_frames"]} frames; {time.monotonic()-started:.1f}s',flush=True)
                        if args.evaluate and total >= args.evaluate:
                            break
                    if writer:
                        new_batch = pa.Table.from_batches([batch])
                        index = new_batch.schema.get_field_index(DEPTH)
                        new_batch = new_batch.set_column(index, new_batch.schema.field(index), pa.array(values, type=new_batch.schema.field(index).type))
                        writer.write_table(new_batch)
                    if args.evaluate and total >= args.evaluate:
                        break
            finally:
                if writer:
                    writer.close()
                pictures.close()
            if args.evaluate:
                break
            assert frame_index == row['length']
            for key, stats in [(DEPTH, depth_stats.stats()),(PREVIEW, preview_stats.stats())]:
                for stat, value in stats.items():
                    row[f'stats/{key}/{stat}'] = value
            all_depth_stats.add(depth_stats)
            all_preview_stats.add(preview_stats)
            print(f'Episode {ep} complete: {frame_index} frames',flush=True)
    finally:
        comparison.close()
        for video in preview_videos.values():
            video.close()
    report = {'source':str(source),'output':str(output),'frames':total,'evaluation_only':bool(args.evaluate),
              'filter':filter_.metadata, 'first_6_seconds_patch_metrics':metrics(samples),
              'smoothed_pixel_fraction':eligible_sum/pixel_count,
              'protected_motion_pixel_fraction':moving_sum/pixel_count,
              'changed_motion_mask_pixels':moving_changed,'changed_invalid_mask_pixels':invalid_changed,
              'source_data_sha256':source_hashes,
              'interpretation':'Temporal noise reduction is not proof of improved absolute accuracy; inspect motion and occlusions before using the derived dataset for training.'}
    assert moving_changed == invalid_changed == 0
    for relative,digest in source_hashes.items():
        assert sha256(source/relative) == digest, 'Source data changed during processing'
    if not args.evaluate:
        assert total == info['total_frames']
        info['features'][DEPTH]['info']['temporal_filter'] = filter_.metadata
        write_json(output/'meta/info.json',info)
        depth_metadata = json.loads((source/'meta/depth.json').read_text())
        depth_metadata['source_dataset'] = str(source)
        depth_metadata['temporal_filter'] = filter_.metadata
        write_json(output/'meta/depth.json', depth_metadata)
        stats = json.loads((source/'meta/stats.json').read_text())
        stats[DEPTH],stats[PREVIEW] = all_depth_stats.stats(),all_preview_stats.stats()
        write_json(output/'meta/stats.json',stats)
        for relative, original in episode_tables.items():
            pq.write_table(pa.Table.from_pylist(episode_rows[relative],schema=original.schema),output/relative)
        # Verify exact order, all non-depth columns and lossless depth decoding.
        for original in files:
            a,b = pq.read_table(original),pq.read_table(output/original.relative_to(source))
            assert a.drop([DEPTH]).equals(b.drop([DEPTH])), 'Non-depth columns changed'
            assert a.num_rows == b.num_rows
            for batch in b.select([DEPTH]).to_batches(max_chunksize=16):
                for entry in batch.column(0).to_pylist():
                    image = cv2.imdecode(np.frombuffer(entry['bytes'],np.uint8),-1)
                    assert image.dtype == np.uint16 and image.shape == (720,1280)
        for video in preview_videos.values():
            with av.open(str(video.path)) as c:
                assert c.streams.video[0].frames == video.count
                assert sum(1 for _ in c.decode(video=0)) == video.count
        report['validation'] = {'all_depth_pngs_decode':True,'all_other_parquet_columns_unchanged':True,'all_preview_frames_decode':True,'source_hashes_unchanged':True}
    write_json(output/'meta/temporal_depth_report.json',report)
    write_json(output/'validation/patch_samples.json',samples)
    print(json.dumps({'frames':total,'metrics':report['first_6_seconds_patch_metrics'],
                      'smoothed_pixel_fraction':report['smoothed_pixel_fraction'],
                      'motion_pixel_fraction':report['protected_motion_pixel_fraction']},indent=2),flush=True)


if __name__ == '__main__':
    main()
