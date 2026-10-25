#!/usr/bin/env python3
"""订阅 ROS 话题并报告频率；--watch 持续输出每秒采样窗口。

用法:
    python3 bridge/topic_rates.py /joint_states /camera1/image_h264 --seconds 2

输出 JSON: {"话题": {"count": 12, "hz": 6.0}}
使用单个 best_effort 原始订阅，兼容两种发布者 QoS，并避免图像反序列化。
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
    parser.add_argument("--watch", action="store_true")
    args = parser.parse_args()

    rclpy.init()
    node = Node("topic_rate_probe")
    counts = {topic: 0 for topic in args.topics}
    subscriptions = {}
    window = max(0.5, args.seconds)
    started = time.monotonic()
    last_discovery = 0.0
    try:
        while rclpy.ok():
            now = time.monotonic()
            if now - last_discovery >= 1.0:
                available = dict(node.get_topic_names_and_types())
                for topic in args.topics:
                    types = available.get(topic)
                    if topic in subscriptions or not types:
                        continue
                    try:
                        message_type = get_message(types[0])
                    except (ImportError, AttributeError, ModuleNotFoundError):
                        continue
                    qos = QoSProfile(depth=1, reliability=ReliabilityPolicy.BEST_EFFORT,
                                     history=HistoryPolicy.KEEP_LAST, durability=DurabilityPolicy.VOLATILE)
                    subscriptions[topic] = node.create_subscription(
                        message_type, topic,
                        lambda _msg, name=topic: counts.__setitem__(name, counts[name] + 1),
                        qos, raw=True)
                last_discovery = now
            rclpy.spin_once(node, timeout_sec=0.02)
            elapsed = time.monotonic() - started
            if elapsed < window:
                continue
            rates = {topic: {"count": count, "hz": round(count / elapsed, 2)} for topic, count in counts.items()}
            payload = {"rates": rates, "seconds": elapsed, "updatedAt": int(time.time() * 1000)} if args.watch else rates
            print(json.dumps(payload), flush=True)
            if not args.watch:
                break
            counts = dict.fromkeys(args.topics, 0)
            started = time.monotonic()
    except (KeyboardInterrupt, rclpy.executors.ExternalShutdownException):
        pass
    node.destroy_node()
    if rclpy.ok():
        rclpy.shutdown()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
