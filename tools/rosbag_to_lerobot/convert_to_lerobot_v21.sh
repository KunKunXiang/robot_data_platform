#!/usr/bin/env bash
# Fast ROS2 MCAP -> LeRobot v2.1 parallel converter using:
#   - Uncompressed temporary PNGs (compress_level=0) on /dev/shm RAM disk (zero SSD wear/throttling)
#   - 2 parallel workers by default (fits safely within 32 GB /dev/shm, avoids HDD seek contention)
#   - 4-camera parallel NVIDIA NVENC hardware encoding
#   - Fixed-index multi-worker merge + automated ffprobe & LeRobotDataset v2.1 verification
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

LEROBOT_PYTHON="${LEROBOT_PYTHON:-/home/zju/miniconda3/envs/lerobot/bin/python3}"
LEROBOT_V21_SRC="${LEROBOT_V21_SRC:-/home/zju/robotdata/.lerobot-v21-src/src}"
TEMP_IMAGE_ROOT="${LEROBOT_TEMP_IMAGE_ROOT:-/dev/shm/lerobot_v21_tmp}"
WORKERS="${WORKERS:-2}"
DECODER_THREADS="${DECODER_THREADS:-8}"
OPENCV_THREADS="${OPENCV_THREADS:-8}"
WRITER_THREADS="${WRITER_THREADS:-10}"
FPS="${FPS:-30}"
IMAGE_WIDTH="${IMAGE_WIDTH:-1280}"
IMAGE_HEIGHT="${IMAGE_HEIGHT:-720}"
REPO_ID=""
TASK=""
BASE_DATASET="-"
KEEP_TEMP=0

usage() {
    cat <<EOF
Usage:
  $(basename "$0") <input_bag_dir> <output_dataset_dir> --task "<task description>" [options]

Options:
  --task <text>          Required. Task text written to tasks.jsonl (overrides episode JSONs).
  --repo-id <id>         LeRobot repo_id (default: local/<basename of output_dataset_dir>).
  --workers <N>          Parallel workers (default: 2; keep <=2 on 32GB /dev/shm).
  --base <dir>           Optional already-converted v2.1 dataset to prepend during merge.
  --fps <N>              Target FPS (default: 30).
  --image-width <W>      Target width (default: 1280).
  --image-height <H>     Target height (default: 720).
  --keep-temp            Do not delete temporary worker directory after merge/verify.
  -h, --help             Show this help.

Environment variables:
  LEROBOT_PYTHON         Python binary with ROS2 + PyAV + OpenCV + PyArrow (default: conda lerobot)
  LEROBOT_V21_SRC        Path to LeRobot v2.1 src directory (default: /home/zju/robotdata/.lerobot-v21-src/src)
  LEROBOT_TEMP_IMAGE_ROOT RAM tmpfs directory for temp PNGs (default: /dev/shm/lerobot_v21_tmp)
EOF
}

if [ $# -lt 2 ]; then
    usage
    exit 1
fi

INPUT_DIR="$(realpath "$1")"
OUTPUT_DIR="$(realpath -m "$2")"
shift 2

while [ $# -gt 0 ]; do
    case "$1" in
        --task) TASK="$2"; shift 2 ;;
        --repo-id) REPO_ID="$2"; shift 2 ;;
        --workers) WORKERS="$2"; shift 2 ;;
        --base) BASE_DATASET="$(realpath "$2")"; shift 2 ;;
        --fps) FPS="$2"; shift 2 ;;
        --image-width) IMAGE_WIDTH="$2"; shift 2 ;;
        --image-height) IMAGE_HEIGHT="$2"; shift 2 ;;
        --keep-temp) KEEP_TEMP=1; shift ;;
        -h|--help) usage; exit 0 ;;
        *) echo "Unknown argument: $1" >&2; usage; exit 1 ;;
    esac
done

if [ -z "$TASK" ]; then
    echo "Error: --task is required" >&2
    exit 1
fi
if [ -e "$OUTPUT_DIR" ]; then
    echo "Error: output directory already exists: $OUTPUT_DIR" >&2
    exit 1
fi
if [ ! -d "$LEROBOT_V21_SRC/lerobot" ]; then
    echo "Error: LEROBOT_V21_SRC does not contain lerobot/: $LEROBOT_V21_SRC" >&2
    exit 1
fi
if [ -z "$REPO_ID" ]; then
    REPO_ID="local/$(basename "$OUTPUT_DIR")"
fi

set +u
source "$REPO_ROOT/scripts/rosbag_environment.sh"
set -u
export PYTHONPATH="$LEROBOT_V21_SRC:${PYTHONPATH:-}"
export LEROBOT_TEMP_IMAGE_ROOT="$TEMP_IMAGE_ROOT/$(basename "$OUTPUT_DIR")_$$"

WORK_ROOT="$(dirname "$OUTPUT_DIR")/.tmp_$(basename "$OUTPUT_DIR")_workers_$$"
mkdir -p "$WORK_ROOT" "$LEROBOT_TEMP_IMAGE_ROOT"

cleanup_shm() {
    rm -rf "$LEROBOT_TEMP_IMAGE_ROOT"
}
trap cleanup_shm EXIT

# Discover valid episodes (all 4 cameras or 2 cameras + joint_states + arm/gripper commands).
# If a --base dataset is supplied, skip episodes already present in base's conversion_report.json.
mapfile -t VALID_EPISODES < <("$LEROBOT_PYTHON" - "$INPUT_DIR" "$BASE_DATASET" <<'PY'
import json, sys, yaml
from pathlib import Path

root = Path(sys.argv[1])
base = sys.argv[2]
done = set()
if base not in ('-', 'none', 'NONE'):
    rep = Path(base) / 'meta/conversion_report.json'
    if rep.is_file():
        done = {e['episode'] for e in json.loads(rep.read_text())['episodes']}

required_base = {
    '/joint_states',
    '/arm_position_controller/commands',
    '/gripper_position_controller/commands',
}

valid, skipped = [], []
for ep_dir in sorted(p for p in root.glob('episode_*') if p.is_dir()):
    if ep_dir.name in done:
        continue
    meta_file = ep_dir / 'metadata.yaml'
    if not meta_file.is_file():
        skipped.append((ep_dir.name, 'missing metadata.yaml'))
        continue
    info = yaml.safe_load(meta_file.read_text())['rosbag2_bagfile_information']
    counts = {t['topic_metadata']['name']: t['message_count'] for t in info['topics_with_message_count']}
    missing = [t for t in required_base if counts.get(t, 0) == 0]
    has_h264 = counts.get('/camera1/image_h264', 0) > 0 and counts.get('/camera2/image_h264', 0) > 0
    has_raw = counts.get('/camera1/image_raw', 0) > 0 and counts.get('/camera2/image_raw', 0) > 0
    if missing or not (has_h264 or has_raw):
        skipped.append((ep_dir.name, f'missing topics: {missing}'))
        continue
    valid.append(int(ep_dir.name.split('_', 1)[1]))

print(f'Valid episodes to convert: {len(valid)}, skipped: {len(skipped)}', file=sys.stderr)
for name, reason in skipped:
    print(f'  SKIP {name}: {reason}', file=sys.stderr)
for idx in valid:
    print(idx)
PY
)

if [ ${#VALID_EPISODES[@]} -eq 0 ]; then
    echo "Error: no valid episodes found to convert in $INPUT_DIR" >&2
    exit 1
fi

TOTAL=${#VALID_EPISODES[@]}
if [ "$WORKERS" -gt "$TOTAL" ]; then
    WORKERS="$TOTAL"
fi

echo "Starting conversion: $TOTAL episodes across $WORKERS worker(s)"
echo "  Input:      $INPUT_DIR"
echo "  Output:     $OUTPUT_DIR"
echo "  Repo ID:    $REPO_ID"
echo "  Task:       $TASK"
echo "  Temp PNGs:  $LEROBOT_TEMP_IMAGE_ROOT"
echo "  Work root:  $WORK_ROOT"

PIDS=()
CHUNK=$(( (TOTAL + WORKERS - 1) / WORKERS ))
for (( w=0; w<WORKERS; w++ )); do
    START=$(( w * CHUNK ))
    SLICE=("${VALID_EPISODES[@]:START:CHUNK}")
    if [ ${#SLICE[@]} -eq 0 ]; then
        continue
    fi
    LOG_FILE="$WORK_ROOT/worker_${w}.log"
    echo "  Launching worker_${w}: ${#SLICE[@]} episodes (${SLICE[0]}..${SLICE[-1]}), log=$LOG_FILE"
    "$LEROBOT_PYTHON" "$SCRIPT_DIR/rosbag_to_lerobot_v21.py" \
        "$INPUT_DIR" \
        --output "$WORK_ROOT/worker_${w}" \
        --repo-id "$REPO_ID" \
        --fps "$FPS" \
        --image-width "$IMAGE_WIDTH" \
        --image-height "$IMAGE_HEIGHT" \
        --task "$TASK" \
        --gpu-encode \
        --decoder-threads "$DECODER_THREADS" \
        --opencv-threads "$OPENCV_THREADS" \
        --image-writer-threads "$WRITER_THREADS" \
        --episodes "${SLICE[@]}" \
        > "$LOG_FILE" 2>&1 &
    PIDS+=($!)
done

FAILED=0
for pid in "${PIDS[@]}"; do
    if ! wait "$pid"; then
        FAILED=1
    fi
done

if [ "$FAILED" -ne 0 ]; then
    echo "Error: one or more workers failed. Inspect logs in $WORK_ROOT" >&2
    exit 1
fi

echo "Merging workers into $OUTPUT_DIR ..."
"$LEROBOT_PYTHON" "$SCRIPT_DIR/merge_lerobot_v21.py" "$BASE_DATASET" "$WORK_ROOT" "$OUTPUT_DIR"

echo "Verifying $OUTPUT_DIR ..."
"$LEROBOT_PYTHON" "$SCRIPT_DIR/verify_lerobot_v21.py" "$OUTPUT_DIR" --repo-id "$REPO_ID"

if [ "$KEEP_TEMP" -eq 0 ]; then
    rm -rf "$WORK_ROOT"
fi

echo "ALL DONE: $OUTPUT_DIR"
