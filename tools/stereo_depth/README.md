# 双目度量深度：为 LeRobot v2.1 数据集补充 depth 特征

本目录保存离线双目深度管线：读取既有 LeRobot v2.1 数据集中的**两路立体相机视频**，
按标定做去畸变 + 极线校正，用 **Fast-FoundationStereo（FFS）** 推断度量深度（uint16 毫米），
写出一个新的 LeRobot v2.1 数据集，新增以下特征：

- `observation.images.depth`：无损 uint16 毫米 PNG，以 `{bytes, path}` struct 存进 episode parquet
- `observation.images.depth_preview`：Turbo 伪彩色 H.264 预览视频（仅供查看，不是训练数据）
- 校正后的左右相机视频（与深度像素对齐到左目）、其余相机视频原样拷贝
- `meta/{info.json, episodes.jsonl, episodes_stats.jsonl, calibration.json, depth.json}`

原始数据集只读，不修改。

## 文件

| 文件 | 作用 |
| --- | --- |
| `add_stereo_depth_to_lerobot_v21.py` | 入口：逐 episode 生成 rectified 双目、深度 PNG、预览视频并重写元数据 |
| `stereo_depth.py` | 标定解析、remap/校正、FFS/SGBM 视差 → 毫米深度、深度统计读取 |
| `ffs_backend.py` | 常驻 FFS 子进程客户端（二进制协议，避免把 torch 放进数据集环境） |
| `ffs_worker.py` | FFS GPU worker：加载 C-Fast 权重，接收左右 RGB，返回 float32 视差 |
| `../stereo_calib_20261214/` | 2026-12-14 标定（默认 `plumb_bob`） |
| `../stereo_calib_20261215_fixk3/` | **推荐**：2026-12-15 `CALIB_FIX_K3` 标定（`k3=0`，消除广角边缘反折，`alpha=0.0` 即实现 `0.98×` 零放大无黑边） |

## 标定格式

入口脚本 `--calibration` 接受与 `stereo_calib_20261214/calibration_20261214.json`
同结构的 JSON：`translation_unit: "meters"`，`left`/`right` 各含 `width/height/k/d/r/p`，
`source_yaml.dataset_mapping` 记录左/右分别对应哪路视频特征
（当前为左 `observation.images.camera2`、右 `observation.images.camera1`）。
`stereo_depth.py` 会用 `P` 里的平移量反算基线 `baseline_m`，并要求左右 `P`
是水平校正的立体对（`P[1,:]` 相同、`P[0,0]` 相同）。

## 依赖

- 数据集处理环境：`/home/zju/miniconda3/envs/lerobot/bin/python3`（`cv2`、`numpy`、`pyarrow`）
- FFS 环境（含 torch + CUDA）：`--ffs-python`，默认
  `/home/zju/lerobot_ws/stereo_sim/env/ffs/bin/python`
- FFS 代码：`--ffs-repo`，默认 `/home/zju/lerobot_ws/stereo_sim/models/ffs_repo`
  （NVlabs/Fast-FoundationStereo，commit `476f4249`）
- 权重：`--ffs-checkpoint`，默认 C-Fast 的
  `model_best_bp2_serialize.pth`（sha256 `7aee8594...`，来源
  `/home/zju/lerobot_ws/stereo_sim/models/c-fast/`，`cfg.yaml` 需与其同目录）
- 视频编码：`ffmpeg` 带 `h264_nvenc`（GPU 编码）；没有 NVENC 时需自行改 CPU 编码

## 用法

```bash
/home/zju/miniconda3/envs/lerobot/bin/python3 \
  tools/stereo_depth/add_stereo_depth_to_lerobot_v21.py \
  /home/zju/lerobot_datasets/1215_v21 \
  /home/zju/lerobot_datasets/1215_v21_depth \
  --calibration tools/stereo_calib_20261215_fixk3/calibration_fixk3.json \
  --num-episodes 20 \
  --alpha 0.00 \
  --inference-width 1280 --inference-height 720 \
  --max-disp 384 --iters 8 \
  --preview-min-m 0.45 --preview-max-m 0.85 \
  --temporal-filter
```

常用参数：

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--left-key` / `--right-key` | `observation.images.camera2` / `camera1` | 左右目视频特征，深度对齐到左目 |
| `--num-episodes` | `20` | 从 episode 0 起取前 N 条 |
| `--alpha` | `0.40` | `stereoRectify` 视野系数；配合 `CALIB_FIX_K3` 标定建议用 `0.00`（`0.98×` 零黑边） |
| `--cx-shift` | `0.0` | 左右目主点同步左移像素（保持 `0` 可避免右目出黑边） |
| `--inference-width/height` | `640×360` | FFS 输入分辨率；`1280×720` 为满血配置 |
| `--iters` / `--max-disp` | `4` / `192` | FFS 迭代次数与最大视差（满血用 `8` / `384`） |
| `--min-depth-m` / `--max-depth-m` | `0.1` / `3.0` | 深度有效范围（米），超出记 0 |
| `--preview-min-m` / `--preview-max-m` | `0.5` / `0.9` | 预览配色范围，也写入 `info.json` 的 `preview_range_m` |
| `--temporal-filter` | 关 | 开启光流运动门控时序去抖（`TemporalDepthFilter`），静止区域抖动降 3× 且运动无拖影 |
| `--overwrite` | 关 | 输出目录已存在时是否清空重来 |

输出示例见 `docs/depth-check/measurements.json` 与
`/home/zju/lerobot_datasets/1210_v21_clean_20ep_depth/meta/depth.json`
（基线 `0.062924 m`、`min_depth_m 0.1`、`max_depth_m 3.0`、分辨率 `1280×720`）。

## 拼接进 Studio 查看

输出的 `observation.images.depth` 带 `is_depth_map: true`、`depth_unit: "mm"`、
`preview_range_m`，直接用 LeRobot Studio 打开即可显示伪彩色深度面板；
原始毫米值保留在 parquet 中，不会被配色范围过滤。

## 与旧版 `tools/stabilize_depth_dataset.py` 的区别

- `stabilize_depth_dataset.py` 是对**已有** uint16 深度做运动保护时序滤波的后处理，
  不推断深度，也不生成新标定。
- 本目录是从 RGB 双目**推断**深度，生成 `depth` 与 `depth_preview` 两个新特征；
  适合只有两路 RGB 录像、没有深度传感器的数据集（如 1210 的 4 路 H264 录制）。
