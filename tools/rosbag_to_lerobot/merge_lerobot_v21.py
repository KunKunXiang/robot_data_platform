import errno
import json
import os
import shutil
import sys
from pathlib import Path

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq


def read_jsonl(path):
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def write_jsonl(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(''.join(json.dumps(row, ensure_ascii=False) + '\n' for row in rows), encoding='utf-8')


def main():
    if len(sys.argv) != 4:
        raise SystemExit('Usage: merge_lerobot_v21.py <base_dir|-> <workers_dir> <output_dir>')
    base_arg = sys.argv[1]
    workers = Path(sys.argv[2]).resolve()
    output = Path(sys.argv[3]).resolve()
    if output.exists():
        raise ValueError(f'Output already exists: {output}')

    def worker_sort_key(path):
        suffix = path.name.split('_', 1)[1] if '_' in path.name else path.name
        return (0, int(suffix)) if suffix.isdigit() else (1, suffix)

    worker_sources = sorted(
        (path for path in workers.glob('worker_*')
         if path.is_dir() and (path / 'meta/episodes.jsonl').is_file()),
        key=worker_sort_key,
    )
    if base_arg in ('-', 'none', 'NONE'):
        sources = worker_sources
    else:
        sources = [Path(base_arg).resolve(), *worker_sources]
    if not sources:
        raise ValueError(f'No valid sources found in {workers}')
    base = sources[0]
    base_info = json.loads((base / 'meta/info.json').read_text())
    chunks_size = int(base_info.get('chunks_size', 1000))
    all_episodes = []
    all_stats = []
    all_reports = []
    history = []
    total_frames = 0

    for source in sources:
        info = json.loads((source / 'meta/info.json').read_text())
        if info['codebase_version'] != 'v2.1':
            raise ValueError(f'Unexpected version: {source}')
        episodes = read_jsonl(source / 'meta/episodes.jsonl')
        stats = read_jsonl(source / 'meta/episodes_stats.jsonl')
        reports = json.loads((source / 'meta/conversion_report.json').read_text())['episodes']
        if not (len(episodes) == len(stats) == len(reports) == info['total_episodes']):
            raise ValueError(f'Incomplete source: {source}')
        source_history = json.loads((source / 'meta/encoding_history.json').read_text())
        for item in source_history:
            history.append({**item, 'starting_episode': len(all_episodes)})

        for episode, episode_stats, report in zip(episodes, stats, reports, strict=True):
            old_index = episode['episode_index']
            new_index = len(all_episodes)
            if episode_stats['episode_index'] != old_index or report['dataset_episode'] != old_index:
                raise ValueError(f'Episode metadata mismatch: {source} {old_index}')
            src_chunks_size = int(info.get('chunks_size', 1000))
            old_chunk = old_index // src_chunks_size
            new_chunk = new_index // chunks_size
            data_path = source / info['data_path'].format(episode_chunk=old_chunk, episode_index=old_index)
            table = pq.read_table(data_path)
            if table.num_rows != episode['length']:
                raise ValueError(f'Frame count mismatch: {data_path}')
            table = table.set_column(
                table.schema.get_field_index('episode_index'), table.schema.field('episode_index'),
                pa.array(np.full(table.num_rows, new_index, dtype=np.int64)))
            table = table.set_column(
                table.schema.get_field_index('index'), table.schema.field('index'),
                pa.array(np.arange(total_frames, total_frames + table.num_rows, dtype=np.int64)))
            destination = output / base_info['data_path'].format(episode_chunk=new_chunk, episode_index=new_index)
            destination.parent.mkdir(parents=True, exist_ok=True)
            pq.write_table(table, destination)

            for key, feature in base_info['features'].items():
                if feature['dtype'] != 'video':
                    continue
                source_video = source / info['video_path'].format(
                    episode_chunk=old_chunk, video_key=key, episode_index=old_index)
                destination_video = output / base_info['video_path'].format(
                    episode_chunk=new_chunk, video_key=key, episode_index=new_index)
                destination_video.parent.mkdir(parents=True, exist_ok=True)
                try:
                    os.link(source_video, destination_video)
                except OSError as error:
                    if error.errno != errno.EXDEV:
                        raise
                    shutil.copy2(source_video, destination_video)

            all_episodes.append({**episode, 'episode_index': new_index})
            shifted_stats = episode_stats['stats'].copy()
            shifted_stats['episode_index'] = episode_stats['stats']['episode_index'].copy()
            shifted_stats['index'] = episode_stats['stats']['index'].copy()
            old_index_start = int(episode_stats['stats']['index']['min'][0])
            index_delta = total_frames - old_index_start
            shifted_stats['episode_index']['min'] = [new_index]
            shifted_stats['episode_index']['max'] = [new_index]
            shifted_stats['episode_index']['mean'] = [float(new_index)]
            for name in ('min', 'max'):
                shifted_stats['index'][name] = [int(v) + index_delta for v in episode_stats['stats']['index'][name]]
            shifted_stats['index']['mean'] = [float(v) + index_delta for v in episode_stats['stats']['index']['mean']]
            all_stats.append({'episode_index': new_index, 'stats': shifted_stats})
            all_reports.append({**report, 'dataset_episode': new_index})
            total_frames += episode['length']
        print(f'Merged {source}: {len(episodes)} episodes', flush=True)

    total_chunks = max(1, (len(all_episodes) + chunks_size - 1) // chunks_size)
    info = base_info.copy()
    info.update(total_episodes=len(all_episodes), total_frames=total_frames,
                total_videos=sum(feature['dtype'] == 'video' for feature in base_info['features'].values()) * len(all_episodes),
                total_chunks=total_chunks, splits={'train': f'0:{len(all_episodes)}'})
    (output / 'meta').mkdir(parents=True, exist_ok=True)
    (output / 'meta/info.json').write_text(json.dumps(info, ensure_ascii=False, indent=4) + '\n')
    write_jsonl(output / 'meta/episodes.jsonl', all_episodes)
    write_jsonl(output / 'meta/episodes_stats.jsonl', all_stats)
    shutil.copy2(base / 'meta/tasks.jsonl', output / 'meta/tasks.jsonl')
    shutil.copy2(base / 'meta/conversion_config.json', output / 'meta/conversion_config.json')
    (output / 'meta/conversion_report.json').write_text(
        json.dumps({'episodes': all_reports}, ensure_ascii=False, indent=2) + '\n')
    (output / 'meta/encoding_history.json').write_text(
        json.dumps(history, ensure_ascii=False, indent=2) + '\n')
    print(f'MERGE_OK episodes={len(all_episodes)} frames={total_frames}', flush=True)


if __name__ == '__main__':
    main()
