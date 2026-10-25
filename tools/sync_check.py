#!/usr/bin/env python3
"""统计 ROS bag 里机械臂状态与双目相机的时间戳同步情况。

用法:
    python3 tools/sync_check.py <bag_dir 或 .mcap>
    python3 tools/sync_check.py /tmp/sync --max-pair-skew-ms 20 --json

输出:
    - 各话题频率与时间跨度
    - 每帧图像到最近 /joint_states 的时间差（中位数 / P95 / 最大值）
    - 左右目配对的时间差分布，以及超过阈值的比例
    - 结论：常值偏移多大、抖动多大、左右目是否同步

只读 bag，不改任何数据。
"""

from __future__ import annotations

import argparse
import bisect
import json
import statistics
import sys
from pathlib import Path

CAMERA_TOPICS = ("/camera1/image_raw", "/camera2/image_raw")
STATE_TOPIC = "/joint_states"


def read_stamps(bag_path: Path, camera_topics: tuple[str, str]) -> tuple[dict[str, list[int]], dict[str, int]]:
    try:
        import rosbag2_py
        from rclpy.serialization import deserialize_message
        from rosidl_runtime_py.utilities import get_message
    except ImportError as error:  # pragma: no cover - 运行环境缺少 ROS
        raise SystemExit(
            "需要 ROS2 环境: source /opt/ros/humble/setup.bash（缺少 %s）" % error
        )

    reader = rosbag2_py.SequentialReader()
    storage_options = rosbag2_py.StorageOptions(
        uri=str(bag_path), storage_id="mcap" if bag_path.is_file() else "")
    converter_options = rosbag2_py.ConverterOptions(
        input_serialization_format="cdr", output_serialization_format="cdr")
    reader.open(storage_options, converter_options)

    wanted = {*camera_topics, STATE_TOPIC}
    types = {topic.name: topic.type for topic in reader.get_all_topics_and_types()}
    stamps: dict[str, list[int]] = {topic: [] for topic in wanted}
    counts: dict[str, int] = {}

    while reader.has_next():
        topic, raw, _bag_stamp = reader.read_next()
        if topic not in wanted:
            continue
        counts[topic] = counts.get(topic, 0) + 1
        try:
            message = deserialize_message(raw, get_message(types[topic]))
        except Exception:
            continue
        header = getattr(message, "header", None)
        if header is None:
            continue
        stamps[topic].append(int(header.stamp.sec) * 1_000_000_000 + int(header.stamp.nanosec))

    for series in stamps.values():
        series.sort()
    return stamps, counts


def nearest_deltas(reference: list[int], target: list[int]) -> list[int]:
    """reference 每个时间点在 target 里最近邻的有符号差（reference - target）。"""
    if not reference or not target:
        return []
    deltas = []
    for value in reference:
        index = bisect.bisect_left(target, value)
        candidates = [target[i] for i in (index - 1, index) if 0 <= i < len(target)]
        best = min(candidates, key=lambda item: abs(item - value))
        deltas.append(value - best)
    return deltas


def summarize(deltas: list[int]) -> dict[str, float] | None:
    if not deltas:
        return None
    absolute = sorted(abs(value) for value in deltas)
    return {
        "median_ms": round(statistics.median(deltas) / 1e6, 2),
        "abs_p95_ms": round(absolute[min(len(absolute) - 1, int(len(absolute) * 0.95))] / 1e6, 2),
        "abs_max_ms": round(absolute[-1] / 1e6, 2),
    }


def rate(stamps: list[int]) -> float:
    if len(stamps) < 2:
        return 0.0
    span = (stamps[-1] - stamps[0]) / 1e9
    return round((len(stamps) - 1) / span, 2) if span > 0 else 0.0


def main() -> int:
    parser = argparse.ArgumentParser(description="检查 bag 内 joint_states 与双目相机的时间戳同步")
    parser.add_argument("bag", type=Path, help="rosbag2 目录或 .mcap 文件")
    parser.add_argument("--max-pair-skew-ms", type=float, default=20.0,
                        help="左右目配对可接受的最大时间差（默认 20ms，30Hz 半帧）")
    parser.add_argument("--json", action="store_true", help="输出 JSON")
    parser.add_argument("--camera-topics", default=",".join(CAMERA_TOPICS),
                        help="左右目话题，逗号分隔（默认 raw，可换压缩话题）")
    args = parser.parse_args()

    camera_topics = tuple(part.strip() for part in args.camera_topics.split(",") if part.strip())
    if len(camera_topics) != 2:
        parser.error("--camera-topics 需要两个话题")
    stamps, counts = read_stamps(args.bag, camera_topics)
    missing = [topic for topic in (*camera_topics, STATE_TOPIC) if not stamps[topic]]
    report: dict[str, object] = {
        "bag": str(args.bag),
        "topics": {
            topic: {"count": len(stamps[topic]), "rate_hz": rate(stamps[topic])}
            for topic in (*camera_topics, STATE_TOPIC)
        },
    }
    if missing:
        report["error"] = f"缺少话题数据: {', '.join(missing)}"
        print(json.dumps(report, ensure_ascii=False, indent=2) if args.json else report["error"])
        return 2

    joint = stamps[STATE_TOPIC]
    camera1 = stamps[camera_topics[0]]
    camera2 = stamps[camera_topics[1]]

    camera1_to_joint = nearest_deltas(camera1, joint)
    camera2_to_joint = nearest_deltas(camera2, joint)
    pair = nearest_deltas(camera1, camera2)
    pair_abs = sorted(abs(value) for value in pair)
    over = sum(1 for value in pair_abs if value > args.max_pair_skew_ms * 1e6)

    # 最近邻配对只能看到"半个帧周期以内"的差异：固定的 25ms 偏移会被最近的
    # 下一帧吃掉，只剩 8ms。要测出常值偏移，按序号对齐同一批帧再看中位数。
    index_offset = None
    if abs(len(camera1) - len(camera2)) <= 2 and len(camera1) > 10:
        aligned = [first - second for first, second in zip(camera1, camera2)]
        index_offset = round(statistics.median(aligned) / 1e6, 2)

    report["camera1_vs_joint"] = summarize(camera1_to_joint)
    report["camera2_vs_joint"] = summarize(camera2_to_joint)
    report["stereo_pair"] = {
        "median_ms": round(statistics.median(pair) / 1e6, 2) if pair else None,
        "abs_p95_ms": round(pair_abs[min(len(pair_abs) - 1, int(len(pair_abs) * 0.95))] / 1e6, 2) if pair else None,
        "abs_max_ms": round(pair_abs[-1] / 1e6, 2) if pair else None,
        "over_threshold_ratio": round(over / len(pair_abs), 4) if pair_abs else None,
        "threshold_ms": args.max_pair_skew_ms,
        "index_offset_ms": index_offset,
    }

    verdict = []
    for name, stats in (("camera1", report["camera1_vs_joint"]), ("camera2", report["camera2_vs_joint"])):
        if not stats:
            continue
        if abs(stats["median_ms"]) > 33.0:
            verdict.append(f"{name} 与 joint_states 存在 {stats['median_ms']}ms 常值偏移，检查时间戳来源")
        if stats["abs_p95_ms"] > 33.0:
            verdict.append(f"{name} 与 joint_states 的抖动 P95 {stats['abs_p95_ms']}ms 偏大")
    if index_offset is not None and abs(index_offset) > 10.0:
        verdict.append(
            f"左右目存在 {index_offset}ms 的常值偏移（按帧序号对齐得出），"
            "最近邻配对看不出来，建议用同一时刻触发或按 stamp 校准")
    if pair_abs and pair_abs[-1] > args.max_pair_skew_ms * 1e6:
        verdict.append(
            f"左右目最大时间差 {round(pair_abs[-1] / 1e6, 2)}ms 超过 {args.max_pair_skew_ms}ms，"
            f"{round(over / len(pair_abs) * 100, 1)}% 的帧会被配对过滤掉")
    report["verdict"] = verdict or ["时间戳同步正常（常值偏移接近 0，抖动与左右目差异均在阈值内）"]

    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        for topic, stats in report["topics"].items():
            print(f"{topic:<26} {stats['count']:>6} 条  {stats['rate_hz']:>6} Hz")
        for key, label in (("camera1_vs_joint", "camera1 -> joint_states"),
                           ("camera2_vs_joint", "camera2 -> joint_states")):
            stats = report[key]
            if stats:
                print(f"{label:<26} 偏移中位 {stats['median_ms']:>7} ms  P95 {stats['abs_p95_ms']:>6} ms  最大 {stats['abs_max_ms']:>6} ms")
        stereo = report["stereo_pair"]
        print(f"{'stereo pair skew':<26} 中位 {stereo['median_ms']} ms  P95 {stereo['abs_p95_ms']} ms  "
              f"最大 {stereo['abs_max_ms']} ms  超阈值 {round((stereo['over_threshold_ratio'] or 0) * 100, 1)}%")
        print(f"{'stereo index offset':<26} {stereo['index_offset_ms']} ms（按帧序号对齐，反映常值偏移）")
        print("")
        for line in report["verdict"]:
            print(f"- {line}")
    return 0 if not any("超过" in line or "偏移" in line for line in verdict) else 1


if __name__ == "__main__":
    sys.exit(main())
