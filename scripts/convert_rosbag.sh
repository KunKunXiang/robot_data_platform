#!/usr/bin/env bash
# Run with a Python environment containing ROS bindings and LeRobot.
set -e
_conversion_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$_conversion_root/scripts/rosbag_environment.sh"
exec "${LEROBOT_PYTHON:-python3}" "$_conversion_root/tools/rosbag_to_lerobot/rosbag_to_lerobot.py" "$@"
