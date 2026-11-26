# ROS2 MCAP → LeRobot v2.1 高速转换工具说明

本目录保存了将 SO-101 ROS2 MCAP 数据集（4 路 4K H.264 相机 + 关节状态/动作命令）高速转换为 **LeRobot v2.1** 格式所需的全部脚本与最佳实践方案。

## 文件清单

| 文件 | 作用 |
| --- | --- |
| `convert_to_lerobot_v21.sh` | **一键入口脚本**：自动加载环境、过滤无效 episode、分片并行转换、合并并做完整性校验 |
| `rosbag_to_lerobot_v21.py` | LeRobot v2.1 转换封装：复用 `rosbag_to_lerobot.py` 的同步采样逻辑，替换了 4 路并行 NVENC 编码、临时 PNG 零压缩写入及 `/dev/shm` 内存盘重定向 |
| `merge_lerobot_v21.py` | 多 worker 输出合并脚本：按 worker 编号顺序合并 parquet/mp4，重算连续 `episode_index`、全局 `index` 及 `episodes_stats.jsonl` |
| `verify_lerobot_v21.py` | 转换后全量校验脚本：校验 `info.json`、parquet 行数与连续索引、非 NaN/Inf、`ffprobe` 逐视频校验帧数/分辨率/帧率、以及实际实例化 `LeRobotDataset` 解码首尾帧 |
| `rosbag_to_lerobot.py` | 底层核心转换逻辑（MCAP 解析、H.264 帧对齐、等比缩放、状态/动作对齐） |
| `conversion_support.py` | 编码器检测与断点续跑辅助模块 |

---

## 高速转换方案与优化原理

LeRobot v2.1 写每个 episode 时会先把 4 路相机的每一帧写为临时 `.png`，再用 `ffmpeg` 编码为 `.mp4` 并立即删除临时 PNG。在 4 路 4K→720p（30 FPS，约 1000 帧/条）场景下，实测有三个主要瓶颈及对应解法：

1. **临时 PNG 零压缩（`compress_level=0`）**
   - 默认 PIL 保存 PNG 使用 `compress_level=6`，会吃掉 **70%–80%** 的 CPU 时间。
   - PNG 是无损格式，`compress_level=0` 只是跳过 zlib 压缩，像素与最终 `.mp4` / `.parquet` 结果 **100% 完全一致**，单条 1000 帧写帧耗时可从 ~120s 降到 ~18s。
2. **临时 PNG 重定向到内存盘 `/dev/shm`（`LEROBOT_TEMP_IMAGE_ROOT`）**
   - 未压缩的 720p RGB PNG 约 `2.76 MB/张`，4 路约 `11 MB/帧`（1050 帧约 `11.3 GB`）。
   - 如果直接写入系统盘（QLC NVMe）或机械硬盘（SMR HDD），并发写爆缓存后会直接掉速到 ~150–200 MB/s（总吞吐卡死在 ~19 帧/秒）。
   - 通过 `LEROBOT_TEMP_IMAGE_ROOT=/dev/shm/lerobot_v21_tmp` 将临时 PNG 写入内存盘，编完单条立刻删除，实现 **零临时盘写入、零 SSD 掉速**。
3. **2 路并行 + 4 路并行 NVIDIA NVENC 硬件编码**
   - 在本机（28 线程 CPU、62 GB 内存 / 32 GB `/dev/shm`、RTX A4000、源数据在机械硬盘）上，**2 个并行 worker** 是最优平衡点：
     - `/dev/shm` 峰值占用 `≤ 2 × 11.3 GB ≈ 22.7 GB < 32 GB`（留有 ~9 GB 安全余量）；
     - 避免过多进程同时随机读机械硬盘导致磁头抖动；
     - 每个 worker 内部 4 路相机并行调用 `h264_nvenc`（1000 帧×4 路仅需 ~11–18 秒）。

### 实测速度对比（4 路 4K H.264 → 720p 30FPS v2.1）

| 方案 | 合计速度 | 单条长 episode (~1000帧) 耗时 | 瓶颈 |
| --- | --- | --- | --- |
| 写机械盘 `sda` + 默认 PNG 压缩 | ~2–4 帧/s | >5 分钟（并发直接卡死） | SMR 机械盘随机写 I/O |
| 写 NVMe + 默认 PNG 压缩 (`level=6`)，4 worker | ~19–20 帧/s | ~138s（4路合计 ~2分钟/3条） | CPU zlib 压缩打满 |
| 写 NVMe + 零压缩 PNG (`level=0`)，4 worker | ~19–20 帧/s | 缓存满后急剧掉速 | QLC NVMe SLC 缓存写爆 |
| **写 `/dev/shm` + 零压缩 PNG (`level=0`)，2 worker（推荐）** | **~50–58 帧/s** | **~30–35s（2路合计 ~3条/分钟）** | 接近 4K 软解+机械盘读上限 |

---

## 环境要求

- **Python 环境**：`/home/zju/miniconda3/envs/lerobot/bin/python3`（Python 3.10，兼容 ROS2 Humble，含 `av`、`cv2`、`pyarrow`、`torch`、`PIL`）
- **ROS2 + MCAP 插件**：由 `../../scripts/rosbag_environment.sh` 自动加载 `/opt/ros/humble` 与仓库内 `.local_ros/opt/ros/humble` 的 `librosbag2_storage_mcap.so`
- **LeRobot v2.1 源码**：默认指向 `/home/zju/robotdata/.lerobot-v21-src/src`（因 conda 环境中默认安装的是 LeRobot v3.0，转换 v2.1 需通过 `PYTHONPATH` 优先加载 v2.1 源码）
- **GPU 编码**：NVIDIA 驱动 + 支持 `h264_nvenc` 的 `ffmpeg` / `ffprobe`

---

## 使用方法

### 1. 一键转换（推荐）

```bash
/home/zju/robot_data_platform/tools/rosbag_to_lerobot/convert_to_lerobot_v21.sh \
  /home/zju/robotdata/1126pickbread \
  /home/zju/lerobot_datasets/1126pickbread \
  --task "Place the bread on the table into the plate"
```

常用可选参数：
- `--repo-id local/my_dataset`：指定 `repo_id`（默认 `local/<输出目录名>`）
- `--workers 2`：并行 worker 数（32GB `/dev/shm` 建议保持 `2`；若内存更大或单条时长更短可酌情调整）
- `--base /path/to/existing_v21`：增量续转，自动跳过 `base` 中已转换过的 episode，并在最后合并到一起
- `--fps 30 --image-width 1280 --image-height 720`：调整帧率与等比缩放目标框
- `--keep-temp`：保留临时 worker 目录用于排查

脚本会自动：
1. 扫描 `metadata.yaml`，跳过缺失 `/joint_states`、`/arm_position_controller/commands`、`/gripper_position_controller/commands` 或相机话题的无效 episode 并打印清单；
2. 将有效 episode 均分给多个 worker，临时 PNG 写入 `/dev/shm`；
3. 调用 `merge_lerobot_v21.py` 按顺序合并；
4. 调用 `verify_lerobot_v21.py` 校验所有 parquet、mp4 和 `LeRobotDataset` 加载；
5. 自动清理 `/dev/shm` 与临时目录。

### 2. 手动分步调用

#### 单 worker 转换指定 episode
```bash
source /home/zju/robot_data_platform/scripts/rosbag_environment.sh
export PYTHONPATH=/home/zju/robotdata/.lerobot-v21-src/src:${PYTHONPATH:-}
export LEROBOT_TEMP_IMAGE_ROOT=/dev/shm/lerobot_v21_tmp

/home/zju/miniconda3/envs/lerobot/bin/python3 \
  /home/zju/robot_data_platform/tools/rosbag_to_lerobot/rosbag_to_lerobot_v21.py \
  /home/zju/robotdata/1126pickbread \
  --output /home/zju/lerobot_datasets/.tmp_workers/worker_0 \
  --repo-id local/1126pickbread \
  --task "Place the bread on the table into the plate" \
  --gpu-encode --decoder-threads 8 --opencv-threads 8 --image-writer-threads 10 \
  --episodes 2 3 4 5
```

#### 合并多个 worker（可选拼接已有 `base` 数据集）
```bash
# 仅合并 workers 目录下的 worker_0, worker_1, ...
/home/zju/miniconda3/envs/lerobot/bin/python3 \
  /home/zju/robot_data_platform/tools/rosbag_to_lerobot/merge_lerobot_v21.py \
  - /home/zju/lerobot_datasets/.tmp_workers /home/zju/lerobot_datasets/1126pickbread

# 或将已有 base 与 workers 合并
/home/zju/miniconda3/envs/lerobot/bin/python3 \
  /home/zju/robot_data_platform/tools/rosbag_to_lerobot/merge_lerobot_v21.py \
  /home/zju/robotdata/lerobot-dataset \
  /home/zju/lerobot_datasets/.tmp_workers \
  /home/zju/lerobot_datasets/1126pickbread
```

#### 独立校验 LeRobot v2.1 数据集
```bash
PYTHONPATH=/home/zju/robotdata/.lerobot-v21-src/src:${PYTHONPATH:-} \
/home/zju/miniconda3/envs/lerobot/bin/python3 \
  /home/zju/robot_data_platform/tools/rosbag_to_lerobot/verify_lerobot_v21.py \
  /home/zju/lerobot_datasets/1126pickbread \
  --repo-id local/1126pickbread
```

---

## 踩坑与注意事项

1. **`merge_lerobot_v21.py` 历史 bug 已修复**：
   - 旧版在合并包含多个 episode 的来源时，对每条 parquet 直接做了 `table['index'] + total_frames`，由于原来源内 `index` 本身已经是累计值，导致从第 2 条起全局 `index` 重复累加错位（例如 `579` 变成 `1158`）；同时 `worker_*` 按字典序排序会把 `worker_10` 排在 `worker_2` 之前。
   - 现已改为直接生成 `np.arange(total_frames, total_frames + num_rows)`，按原始 `min` 差值精确平移 `episodes_stats.jsonl`，并按 worker 数字编号排序。
2. **Task 文本覆盖**：
   - `rosbag_to_lerobot_v21.py` 中设置了 `converter.task_for_episode = lambda path, fallback: fallback`，强制统一使用 `--task` 传入的任务描述，避免录制测试阶段写入 `episode_xxxx.json` 的临时名称（如 `test1126`、`123`）污染训练任务文本。
3. **关于 `/dev/shm` 空间**：
   - 每条 35 秒（1050 帧）4 路 720p 未压缩 PNG 约占用 `11.3 GB`。在 32 GB `/dev/shm` 上建议 `--workers 2`；如果单条录制超过 50 秒，请将 `--workers` 设为 `1` 或增大 `/dev/shm` 挂载大小。
