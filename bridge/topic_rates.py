#!/usr/bin/env python3
"""一次性订阅若干 ROS 话题，报告它们在给定时间窗内的实际频率。

用法:
    python3 bridge/topic_rates.py /joint_states /camera1/image_h264 --seconds 2

输出 JSON: {"话题": {"count": 12, "hz": 6.0}}
可靠/尽力两种 QoS 各订阅一次，这样 reliable 与 best_effort 的发布者都能统计到。
"""

from __future__ import annotations

import argparse
import json
import time

import rclpy
from rclpy.node import Node
from rclpy.qos import DurabilityPolicy, HistoryPolicy, QoSProfile, ReliabilityPolicy
from rosidl_runtime_py.utilities import get_message


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("topics", nargs="+")
    parser.add_argument("--seconds", type=float, default=2.0)
    args = parser.parse_args()

    rclpy.init()
    node = Node("topic_rate_probe")
    counts = {topic: 0 for topic in args.topics}
    available = dict(node.get_topic_names_and_types())

    for topic in args.topics:
        types = available.get(topic)
        if not types:
            continue
        try:
            message_type = get_message(types[0])
        except (ImportError, AttributeError, ModuleNotFoundError):
            continue
        # 只订阅 best_effort：它既能匹配 best_effort 发布者，也能匹配 reliable 发布者；
        # 两种都订阅会重复计数（reliable 发布者会同时喂给两个订阅）。
        qos = QoSProfile(depth=10, reliability=ReliabilityPolicy.BEST_EFFORT,
                         history=HistoryPolicy.KEEP_LAST,
                         durability=DurabilityPolicy.VOLATILE)
        node.create_subscription(
            message_type, topic,
            lambda _msg, name=topic: counts.__setitem__(name, counts[name] + 1),
            qos)

    deadline = time.monotonic() + max(0.5, args.seconds)
    while time.monotonic() < deadline and rclpy.ok():
        rclpy.spin_once(node, timeout_sec=0.05)

    print(json.dumps({
        topic: {"count": count, "hz": round(count / args.seconds, 2)}
        for topic, count in counts.items()
    }))
    node.destroy_node()
    rclpy.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
