#!/usr/bin/env bash
# Source this file before starting ROS bag data tools or the web server.
# ROS_SETUP overrides the ROS setup file. ROSBAG_PLUGIN_PREFIX optionally points
# at an unpacked ROS installation containing rosbag storage plugins.
_robotdata_project_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
_robotdata_ros_setup="${ROS_SETUP:-/opt/ros/${ROS_DISTRO:-humble}/setup.bash}"
if [ -f "$_robotdata_ros_setup" ]; then
    source "$_robotdata_ros_setup"
elif [ -n "${ROS_SETUP:-}" ]; then
    echo "错误: ROS_SETUP 文件不存在: $ROS_SETUP" >&2
    return 1
fi
_robotdata_plugin_prefix="${ROSBAG_PLUGIN_PREFIX:-$_robotdata_project_root/.local_ros/opt/ros/${ROS_DISTRO:-humble}}"
if [ -d "$_robotdata_plugin_prefix/share/ament_index" ]; then
    case ":${AMENT_PREFIX_PATH:-}:" in
        *":$_robotdata_plugin_prefix:"*) ;;
        *) export AMENT_PREFIX_PATH="$_robotdata_plugin_prefix${AMENT_PREFIX_PATH:+:$AMENT_PREFIX_PATH}" ;;
    esac
    case ":${LD_LIBRARY_PATH:-}:" in
        *":$_robotdata_plugin_prefix/lib:"*) ;;
        *) export LD_LIBRARY_PATH="$_robotdata_plugin_prefix/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}" ;;
    esac
    export ROSBAG_PLUGIN_PREFIX="$_robotdata_plugin_prefix"
    echo "ROS bag 插件目录: $ROSBAG_PLUGIN_PREFIX"
elif [ -n "${ROSBAG_PLUGIN_PREFIX:-}" ]; then
    echo "错误: ROSBAG_PLUGIN_PREFIX 中没有 ament 索引: $ROSBAG_PLUGIN_PREFIX" >&2
    return 1
fi
unset _robotdata_project_root _robotdata_ros_setup _robotdata_plugin_prefix
