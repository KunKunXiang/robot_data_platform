# ROS bag → LeRobot v3（ACT / π0.5）

正式入口是仓库内的 `tools/rosbag_to_lerobot/rosbag_to_lerobot.py`，也可用
`scripts/convert_rosbag.sh` 自动加载 ROS 与 MCAP 插件环境。不需要另外复制本机临时脚本。
输入是包含 `episode_xxxx/metadata.yaml` 和 MCAP 文件的目录；转换只读取 bag，
输出是独立的 LeRobot v3 数据集，不会上传 Hugging Face。

## 图像、状态和动作

默认 **1280×720、30 FPS、RGB，无 depth**。双目 4K 等比例缩小到输出框内，
不拉伸、不裁剪、不做双目校正；camera3/4 存在时一并保留。编码为 H.264 / yuv420p。
不同长宽比的输入可能得到小于输出框的尺寸，以实际 feature shape 为准。
设置 `--image-width 0 --image-height 0` 可保留源尺寸；4K 会增加内存和存储开销。

| LeRobot 字段 | 来源 | 采样方式 |
| --- | --- | --- |
| `observation.images.camera1` | `/camera1/image_h264`，其次 `/camera1/image_raw` | 距固定网格最近的图像 |
| `observation.images.camera2` | 对应的 camera2 topic | 以已选 camera1 的时间为锚点匹配 |
| `observation.images.camera3/4` | `/camera3/4/image_h264`，其次旧版 `/camera3/4/image_raw/compressed`，可选 | 最近 H264 或 JPEG 图像 |
| `observation.state` | `/joint_states` | 按关节 `1..6` 重排的最近实际反馈 |
| `action` | `/arm_position_controller/commands`（5 维）和 `/gripper_position_controller/commands`（1 维） | 不晚于采样时刻的最新目标 |
| `observation.source_time` | 原始采样网格 | 相对每轮有效重叠起点的秒数 |
| `observation.stereo_skew` | 左右目配对时间 | 两路图像头时间差的绝对值，单位秒 |

状态和动作均为 **6 维、弧度**；不能把实际反馈当作示教动作。
任务文字优先读同名 `episode_xxxx.json`，缺失时使用 `--task`；没有任务时拒绝正式转换。

图像和关节状态默认使用 **`header.stamp`**，控制器命令没有 header，使用 bag 接收时间。
H.264 压缩数据始终按 bag 顺序送入解码器；录制开头丢弃无法独立解码的非关键帧，
直到完整的 SPS/PPS/IDR；这适用于四路 H264，`dropped_initial_h264_frames` 分别记录各路前缀数量。
写入每轮之前检查解码帧数和时间戳数量一致。
当前帧到时间戳映射要求源时间严格递增，重排/B 帧或重复时间戳会报错，不能盲目排序压缩包。

旧 bag 没有有效 header 时，先检查时钟，再显式选 `--timestamp-source received`。
它会对图像和状态统一采用接收时间；双目编码延迟可能导致与动作对齐偏移。

默认图像/状态容差 20 ms，命令最长保留 40 ms，左右目最大差 20 ms，
分别由 `--max-image-skew-ms`、`--max-state-skew-ms`、`--max-command-age-ms`、
`--max-stereo-skew-ms` 调整。缺失采样被省略，视频和常规 `timestamp` 仍是固定 FPS；
真实时间间隔保留在 `observation.source_time`。训练前检查报告里的 `max_source_gap_s`，
必要时剔除或拆分有明显停顿的段，避免动作序列跨越缺口。

## 运行环境

需要同一个 Python 环境能导入 ROS2 的 `rosbag2_py`、`rclpy`、消息类型，以及 LeRobot、
PyAV、OpenCV、NumPy、Pillow、PyArrow；另需系统 `ffmpeg` 和 `ffprobe`。
ROS2 Humble 通常使用 Python 3.10，不能直接混用不同 ABI 的 ROS 绑定。

```bash
cd robot_data_platform
export LEROBOT_PYTHON="$HOME/miniconda3/envs/lerobot/bin/python"
# 可选：插件不在标准 ROS 安装中时，指定包含 share/ament_index 和 lib 的前缀。
# export ROSBAG_PLUGIN_PREFIX=/path/to/local_ros/opt/ros/humble
# 可选：指定 ROS_SETUP=/path/to/setup.bash。
```

LeRobot 0.4 与 0.5 的创建/续写通过兼容层调用；编码 worker 适配这两个版本的不同位置，
不修改已安装的库文件。本机完成了 0.4 的实际转换、续写和 NVENC 回归验证；
未知 writer API 会明确报错，不会静默退回另一种编码方式。

## 先预检，再转换

```bash
./scripts/convert_rosbag.sh "$HOME/robot_datasets/PickBreadMerged" --dry-run
```

预检会完整读取并验证解码，不写输出、不加载深度模型、不要求 GPU。
报告中的 `frames` 应接近 `duration_s * fps`，开头非关键帧、不同话题首尾和缺失采样会减少帧数。

先取两段各 8 帧验证，使用单独的小样目录：

```bash
./scripts/convert_rosbag.sh "$HOME/robot_datasets/PickBreadMerged" \
  --output "$HOME/lerobot_datasets/PickBread_rgb_sample" \
  --repo-id local/PickBread_rgb_sample --episodes 0 27 --limit-frames 8 \
  --task 'Put all the bread on the table into the plate.'
```

正式 CPU 转换，输出目录必须不存在：

```bash
./scripts/convert_rosbag.sh "$HOME/robot_datasets/PickBreadMerged" \
  --output "$HOME/lerobot_datasets/PickBread_rgb_v3" \
  --repo-id local/PickBread_rgb_v3 \
  --task 'Put all the bread on the table into the plate.'
```

默认按 CPU 数选择最多 20 个 PNG 写入线程、每路最多 8 个 H.264 解码线程、
OpenCV 最多 8 线程；CPU 编码每路默认约 `CPU 线程数 / 4`，最多四路同时执行。
可用 `--image-writer-threads`（别名 `--writer-threads`）、`--decoder-threads`、
`--opencv-threads`、`--encoder-threads` 调整。逐帧写入，PNG 待写队列限制为
写入线程数的两倍，不再把整轮四路解码图像堆在内存中；输入 raw 图像仍逐轮读入内存，
大数据建议使用录制的 H.264 / JPEG。

## GPU 并行编码

在同一正式转换命令末尾加 **`--gpu-encode`**：

```bash
./scripts/convert_rosbag.sh "$HOME/robot_datasets/PickBreadMerged" \
  --output "$HOME/lerobot_datasets/PickBread_rgb_gpu_v3" \
  --repo-id local/PickBread_rgb_gpu_v3 --gpu-encode \
  --task 'Put all the bread on the table into the plate.'
```

CPU 仍负责解码、INTER_AREA 缩放、PNG 写入和统计；各相机用独立 ffmpeg 进程
在 NVIDIA NVENC 上并行编码。启动前实际测试编码器和驱动是否可用。
NVENC 使用 p4 / VBR CQ23；CPU 使用 libx264 fast / CRF23。
两种编码都为 GOP2、无 B 帧，可通过 `--video-quality` 改变 CRF/CQ；
**CRF 和 CQ 数字相同不代表等画质或等码率**。这不是整条流水线 GPU 化，整体提速取决于其余步骤。

每路 MP4 写完后，检查帧数、分辨率和 FPS，通过后才删除该路临时 PNG。
硬件编码失败会报错并保留诊断，不会自动转 CPU 后让用户误以为仍在使用 GPU。

## 进度、断点续跑与验证

输出旁边的 `<数据集名>.progress.json` 含阶段（`running`、`encoding`、`complete`、
`interrupted`、`failed`）、已完成/总轮数、已处理帧数和本次运行耗时。
输出内部保留：

- `meta/conversion_config.json`：时间对齐、尺寸、采样率和当前编码参数。
- `meta/conversion_report.json`：每轮缺失采样、首 GOP 丢弃量、最大双目偏差和源时间缺口。
- `meta/encoding_history.json`：每次续跑从第几轮开始以及 CPU/GPU 编码参数。
- `meta/merge_sources.json`：输入带有来源映射时原样复制。

Ctrl-C 后再用相同输入、输出、采样配置和任务参数，加 `--resume`：

```bash
./scripts/convert_rosbag.sh "$HOME/robot_datasets/PickBreadMerged" \
  --output "$HOME/lerobot_datasets/PickBread_rgb_v3" \
  --repo-id local/PickBread_rgb_v3 --resume --gpu-encode \
  --task 'Put all the bread on the table into the plate.'
```

续跑允许切换 CPU/GPU 和线程数，已完成轮次保留。先校验源 episode 顺序、
Parquet 轮数/帧数、视频长度和采样配置，再重建统计、清除下一轮未完成的 PNG 并重做该轮。
不能同时对同一个输出启动两个转换进程。

若恰好在保存一轮时被强制中止，可能留下尚未提交的 Parquet 或视频尾部，
脚本会拒绝不一致的检查点，避免自动截断用户数据；保留目录以供检查，必要时转到新目录。
转换异常不再删除整个输出。小样 `--limit-frames` 不能在续跑时去掉后冒充完整轮次，
正式数据必须使用新的输出目录。

转换后用 LeRobot 加载首尾样本，并在平台里回放确认动作完整、画面清晰：

```bash
"$LEROBOT_PYTHON" bridge/dataset_catalog.py quality \
  --root "$HOME/lerobot_datasets" --dataset PickBread_rgb_v3
```

本机回归测试（GPU 测试需要 NVIDIA 驱动和 NVENC）：

```bash
source scripts/rosbag_environment.sh
RUN_NVENC_TESTS=1 "$LEROBOT_PYTHON" -m unittest discover \
  -s tools/rosbag_to_lerobot -p 'test_*.py' -v
"$LEROBOT_PYTHON" -m unittest bridge.test_lerobot_dataset_compat -v
```

训练与推理必须保持相机顺序、视野、预处理、关节顺序和单位一致；4K 相机推理时
也应经过与训练相同的等比例缩放，再进入策略模型的图像处理。
