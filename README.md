# 通用机械臂数据平台

这是一个与机械臂型号解耦的控制、数据采集与管理网页。平台通过 ROS 2
适配器接入机械臂，网页服务负责实时控制传输、摄像头、ROS bag 和数据集管理。
当前仓库提供的第一个设备适配器是 SO-101 Leader/Follower；后续机械臂应实现
相同的 ROS 2 接口接入，而不是把型号逻辑写进平台。平台范围仅包含遥操作、数据
采集、回放和数据管理；数据编辑通过 LeRobot Studio 完成。

当前验收范围是：

- 网页遥操作与多路摄像头预览
- ROS bag 与 LeRobot 兼容 Dataset 的录制、追加 Episode 和视频编码
- Dataset/Episode 浏览、同步回放、审核和质量扫描
- LeRobot Studio 数据集查看与编辑

## 界面与操作

以下截图来自实际运行的 SO-101 平台。相机数量、串口和数据集名称以部署环境为准。

### 1. 查看实时画面与关节反馈

首页中间显示四路相机和从臂关节反馈。左右面板收起时，可以完整查看实时画面；点击左侧「机械臂连接」或右侧「数据录制」即可展开，填写的信息在收起后保留。

![首页：左右侧栏收起，中央显示四路实时相机与关节状态](./docs/images/live-preview.png)

### 2. 连接机械臂

展开左侧「机械臂连接」，确认从臂串口、主臂编号和控制刷新率。点击「启动遥操作」后，在浏览器弹出的串口选择器中选择连接到操作电脑的主臂串口。

![机械臂连接：左侧展开设备配置和遥操作按钮](./docs/images/arm-connection.png)

### 3. 选择话题并录制

展开右侧「数据录制」，填写数据集名称、任务描述、计划轮数与单轮时长。话题按用途分组，可以搜索；每张卡片显示完整话题名称和每秒自动更新的频率。勾选需要保存的相机、关节反馈和控制指令，再点击「开始采集任务」，等状态显示「录制中」后开始动作。

「等待数据」表示当前采样窗口没有收到消息；控制指令在未遥操作时可能没有发布，仍可勾选并随 bag 录制。录制直接使用 ROS bag，无需先启动网页遥操作。

![录制面板：任务设置、分组话题、完整名称和实时频率](./docs/images/recording-topics.png)

### 4. 浏览与检查数据

点击顶部「数据」，按数据集查看已保存的 Episode，并进入「Studio 预览」检查相机画面、关节状态与动作曲线。原始 bag 保存在机器人主机的 `DATASET_ROOT`；网页预览缓存与训练数据转换分别处理。

![数据管理：查看数据集、采集段数、审核状态并进入 Studio 预览](./docs/images/datasets.png)

进入 Studio 后，左侧选择 Episode，上方同步查看多路相机，下方对照控制指令与实际关节反馈；拖动底部时间轴可以定位到某个动作，检查画面和曲线是否同步。

![Studio 数据管理与回放：左侧切换 Episode，上方四路视频，下方显示动作和关节曲线及原始消息，底部拖动时间轴](./docs/images/dataset-studio.png)

训练时，将整个数据集目录（`episode_xxxx/` 及同名 `.json` 任务信息）复制到训练电脑，再转换为 LeRobot 格式；`.lerobot-web/` 是网页缓存，无需一起传输。转换工具见 [ROS bag 转 LeRobot ACT 数据集](docs/ROSBAG_TO_ACT.md)。

## 系统结构

```text
操作电脑                                  机器人主机
┌──────────────────────┐                 ┌──────────────────────────┐
│ 浏览器                │ WebRTC / WS    │ robot-server             │
│  ├─ Web Serial Leader ├────────────────>│  ├─ ROS2 Web bridge       │
│  ├─ 遥操作 / 录制     │ HTTP            │  ├─ USB 摄像头            │
│  └─ 数据管理          ├────────────────>│  └─ Dataset recorder      │
└──────────────────────┘                 │           ↓              │
                                         │ 设备适配器 → 机械臂      │
                                         └──────────────────────────┘
```

控制链路、Web Serial、ICE/STUN/TURN 和故障定位见 [浏览器串口与实时控制链路](docs/CONTROL_TRANSPORTS.md)。

## 一键启动

项目有一键启动脚本：

```bash
cd ~/so101_hardware_cpp
./start.sh
```

脚本会完成以下操作：

1. 构建并加载当前机械臂适配器、描述包和 Web bridge。
2. 启动 `so101_driver` 轻量驱动（直接读写 Feetech 总线，发布 `/joint_states`、订阅两个命令话题）和 Web bridge。
3. 检查 Node.js、前端和采集依赖，并按需增量构建。
4. 自动生成或复用局域网 HTTPS 证书。
5. 启动托管网页、API、WebSocket 和 WebRTC 的 Robot Server。
6. 退出时回收本次启动的 ROS2 与网页进程组。

不接机械臂、只用数据平台（浏览 / 回放 / 审核 / 质量扫描）时：

```bash
cd ~/robot_data_platform
./start_data_platform.sh
```

该脚本不会启动机械臂驱动和 ROS2 控制桥，服务端以 `DATA_ONLY=1` 运行，遥操作不可用；若启动环境已加载 ROS 2，仍可订阅现有话题录制 bag。

Robot Server 通过 `/cameraN/preview/compressed` 接收预览：camera1/2 是 GMSL 双目（640×360、约 20 Hz），camera3/4 是两路 USB 相机（MJPG 直转，约 9 Hz）。录制 ROS bag 时 camera1/2 用 `/cameraN/image_h264`（4K H264，双路约 8 MB/s，实测满 30 Hz），camera3/4 用 `/cameraN/image_raw/compressed`（MJPG 原样，约 260 KB/帧）。raw 720p 双路需要 165 MB/s，实测会掉到 23~25 Hz，因此不再作为默认录制源。

录制面板按用途分组列出 ROS 话题，支持搜索和完整名称换行，后台按 1 秒窗口持续测量频率并自动更新，勾选后只把这些话题写入 bag；选择随 episode 一起写进 sidecar，便于回溯。

默认映射为 `/dev/video8 -> /camera1`、`/dev/video10 -> /camera2`，可在启动时覆盖：

```bash
ROS_CAMERA1_DEVICE=/dev/video0 ROS_CAMERA2_DEVICE=/dev/video2 ./start.sh
```

相机状态和压缩流分别可通过 `/api/cameras`、`/api/self-check`、`/video/camera` 和 `/video/camera2` 查看。ROS 模式下设备映射在启动时确定，网页中的设备选择器会锁定；需要换设备请修改上述变量后重启。

如果部署环境已有其他 ROS 相机驱动，可保留 `CAMERA_SOURCE=ros` 并设置 `ENABLE_CAMERA=0`，关闭本项目的相机启动逻辑，只让已有话题被网页桥接。旧版直接读取 V4L2 的路径仍可用：

```bash
CAMERA_SOURCE=usb ./start.sh
```

默认地址：

- 网页：脚本打印的 `https://<局域网IP>:5173`
- Robot API：`https://localhost:5173`
- 数据管理：`https://<局域网IP>:5173/#datasets`

首次启动后，将 `robot_data_platform/.certs/robot-lan-ca.crt` 导入访问网页设备的受信任根证书。若自动检测的局域网 IP 不正确，可使用 `HTTPS_HOST=192.168.1.36 ./start.sh`。浏览器 Web Serial 依赖安全上下文，不建议在网页串口模式下关闭 HTTPS。

为兼容局域网 IP、反向代理和 FRP 入口变化，Better Auth 的 Origin/CSRF 校验已关闭；登录会话和角色权限校验仍然保留。请不要将服务直接暴露到不受信任的公网。

日常启动会复用前后端构建缓存；前端源码变化时会自动重新构建生产资源。

首次部署只需为数据工具安装所需的 Python 依赖；ROS2/C++ 机械臂控制本身不依赖 LeRobot 源码：

```bash
/path/to/lerobot/bin/python3 -m pip install -e '/path/to/lerobot[feetech]'
```

如果 Python 或数据目录不在默认位置：

```bash
PYTHON_PATH=/path/to/lerobot/bin/python3 \
LEROBOT_PYTHON_PATH=/path/to/lerobot/bin/python3 \
DATASET_ROOT=/data/lerobot_datasets \
./start.sh
```

## 机械臂适配器

平台本身不绑定机械臂型号。一个设备适配器负责提供关节状态、控制命令、相机话题、
标定与紧急释放能力。当前 `start.sh` 选择 SO-101 适配器，因此下面的设备映射只对
该适配器生效；接入其他机械臂时应增加对应 ROS 2 驱动与 launch 文件。

接口边界见 [机械臂适配器约定](docs/ROBOT_ADAPTER_CONTRACT.md)。将平台迁移到另一台
机械臂的完整操作步骤见 [迁移到其他机械臂](docs/MIGRATE_TO_ANOTHER_ROBOT.md)。

### SO-101

默认设备映射如下，请以实际接线为准：

| 设备 | 串口 | 默认 ID |
| --- | --- | --- |
| Follower | `/dev/ttyACM0` | `R12253102` |
| Leader | `/dev/ttyACM1` | `R07253102` |

启动完整 ROS2 控制栈：

```bash
./start.sh
```

Follower 串口由机器人主机上的 ROS2 hardware plugin 打开。控制来源有两种：

- `主臂串口`：Leader 连接机器人主机。
- `网页串口`：Leader 连接操作电脑，由 Chrome/Edge Web Serial 读取，经 WebRTC 或 WebSocket 发送到机器人主机。

点击“启动遥操作”后，浏览器会弹出主臂串口选择框；选定并校验串口后启动控制。ROS bag 录制可独立使用，无需先启动遥操作。

## 数据采集

在概览页右侧填写数据集名称、任务和 Episode 参数。录制直接订阅所选 ROS 话题，不依赖遥操作、网页相机预览或关节反馈的新鲜度；暂未发布的话题会等待数据。停止遥操作不会停止独立的录制任务，请使用录制面板保存或结束任务：

1. 在录制面板勾选要录制的话题（默认勾选 `/joint_states`、两个控制器命令和两路 `image_h264`，面板会显示每个话题的实测频率），再点击“开始录制”。
2. 完成动作后点击“停止并保存”。
3. 打开“数据管理”检查 Episode、双路视频和质量报告。

默认输出：

```text
~/robot_datasets/<dataset>/
  meta/
  data/
  videos/
  .lerobot-web/reviews.json

```

同名 Dataset 只有在 FPS、相机分辨率、关节名称和顺序一致时才会追加。录制器兼容 LeRobot 0.4 与 0.5+；兼容逻辑封装在本项目内，不修改 LeRobot。

已有安装若存在 `~/lerobot_datasets` 且尚未创建 `~/robot_datasets`，服务会继续读取
旧目录。也可以始终通过 `DATASET_ROOT` 明确指定数据位置。

采集相关环境变量：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `RECORDING_MAX_SENSOR_AGE_MS` | `250` | 允许的最大传感器数据年龄 |
| `RECORDING_MAX_CAMERA_SKEW_MS` | `100` | 两路相机最大时间差 |
| `DATASET_STREAMING_ENCODING` | `auto` | LeRobot 0.5+ 实时视频编码策略 |
| `DATASET_VIDEO_CODEC` | `auto` | 视频编码器 |

每个 Episode 都会新起一个 `ros2 bag record` 进程，它必须重新完成 DDS 发现，各话题的
订阅匹配完成时刻并不相同。实测同一个 Episode 内，不同话题的第一条消息相差 0～3.2 秒，
但结束时刻一致——丢的是开头那段，不是错峰开录。

因此录制器用 `--start-paused` 启动：暂停期间照常接收但不写盘，等日志报出所有话题都已
`Subscribed` 之后，通过 PTY 发送一个空格恢复录制。恢复的那一刻所有话题同时开始写入，
bag 里不会出现“某一路晚一两秒”的前缀。界面在恢复前保持“准备中”，`startedAt`、
自动停止计时都从恢复时刻算起。等待上限 20 秒，超时会明确报出没有数据的话题。

rosbag2 只在 stdin 是终端时接受 SPACE，所以外层用 `script -q -c` 分配 PTY；系统若缺少
`script`（util-linux）会退回不暂停模式并告警——此时仍可能出现开头单路缺帧。

## 在 LeRobot Studio 中预览 ROS 2 bag

在数据管理中选择 ROS 2 bag 数据集，点击 Studio 即可打开。支持本平台的
`episode_0000/` 多 Episode 目录，也支持数据集根目录直接包含 ROS 2 MCAP 或
SQLite3 bag（分片录制需保留 `metadata.yaml`）。

首次打开会显示准备进度，服务器将关节曲线与视频生成到数据集
`.lerobot-web/studio-rosbag/` 的独立缓存；之后可复用。源 bag 或 Episode 任务信息
变化后会生成新版本，但逐轮复用兼容的已有预览：只处理新增、内容变化或此前失败的
Episode。复用前检查该轮文件的路径、大小、修改时间、预览 FPS 与缓存格式版本；
缺少缓存文件时自动从源 bag 重建。视频优先使用硬链接，避免重复占用磁盘空间。
首次生成仍需读取原始 bag 并解码非 H264 图像；默认并行处理两路相机。可用
`ROSBAG_PREVIEW_WORKERS=1` 降低资源占用，或设为 `4` 测试更高并发（上限 4）。
正在录制的数据集需先结束录制。

- 读取 `/joint_states` 和已录制的机械臂 / 夹爪命令，缺少命令时仍可预览。
- 支持 raw Image、JPEG / PNG CompressedImage，以及本平台无 B 帧的 H264 相机流。
- 支持 `16UC1` / `mono16`（毫米）及 `32FC1`（米）原始深度图的伪彩色预览；
  固定显示 0–5 米，无效值显示黑色。`compressedDepth` 暂不支持，会给出明确错误。
- camera1/2 的 H264 直接封装为 MP4：保留原始码流、分辨率和帧顺序，按采集时间戳播放，
  不解码重编码，也不强行补帧到固定 FPS。录制若从 GOP 中间开始，会从首个完整关键帧开始显示。
  采集侧偶发把相邻两帧的采集时刻互换时，预览会按码流顺序还原这两个数值并记录告警，
  不交换帧本身，也不会因此放弃整个数据集。
  其余图像 / 深度预览限制在 960×540 以内，以 30 FPS 生成。
  关节反馈取最近值，控制命令保持前值；非 H264 图像保持前帧，起止之外保持首末帧。
  没有历史命令的位置记为 NaN，不用关节反馈伪造 action。
- 某个 Episode 无法预览（bag 损坏、编码不支持、分辨率变化等）时只跳过该段：其余
  Episode 照常生成，跳过原因写进 `meta/rosbag_preview.json` 的 `issues`，并在 Studio
  打开数据集时显示出来。只有全部 Episode 都失败才算预览失败。
  同时将结果保存到 `.lerobot-web/preview-checks.json`，在数据管理的「自动检查」
  和「有问题」筛选中按原始 Episode 编号展示；告警与错误保留各自级别，
  不修改人工审核状态。源文件变化后旧检查失效，显示「待预览检查」，重新生成后更新。
- 某路话题比 Episode 起点晚 0.5 秒以上才开始有数据（录制开头订阅没跟上）时，
  同样记为 `issues` 里的告警，说明该段开头缺了多少秒，便于判断是否要重录。
- H264 预览保留原始 4K 码流。播放时由浏览器原生解码，只在暂停、拖动或偏差超过
  0.25 秒时 seek；否则 4K 每秒 30 次 seek 会让画面明显掉帧。播放帧时钟按实际经过的
  时间推进，回调延迟时补齐帧数，并保留不足一帧的时间余量，避免时钟越走越慢、
  周期性把正常播放的视频向后拉。此逻辑同时用于 ROS bag 预览和 LeRobot 数据集。
  预览缓存因此与原始
  bag 同量级（30 秒双路约 300 MB），可在 `.lerobot-web/studio-rosbag/` 清理。
- 此入口用于查看与同步回放，关闭训练数据导出。完整精度的深度信息始终保留在
  原始 bag；LeRobot 训练数据应在其他电脑上转换。

预览解释器使用 `PYTHON_PATH`，需同时能加载 ROS 2 Humble 的 Python 模块和
`pyarrow`、`numpy`、`opencv-python`、`av`（含 libx264）。从已加载 ROS 2 环境的
平台启动脚本运行即可沿用 ROS 路径；缺少依赖时，Studio 会显示服务端错误。

在其他 Ubuntu/ROS 2 Humble 电脑预览 MCAP 时，还需要 ROS 的存储插件；仅安装 Python 的 `mcap` 包不能替代它：

```bash
sudo apt install ros-humble-rosbag2-storage-mcap
./start_data_platform.sh
```

两个启动入口都会通过 `scripts/rosbag_environment.sh` 加载本机 ROS 环境。`ROS_SETUP` 可指定自定义 `setup.bash`。无管理员权限、使用已解压的 ROS 插件时，可把对应架构的插件前缀放到 `.local_ros/opt/ros/humble/`（本机依赖，不提交 Git），或显式指定：

```bash
ROSBAG_PLUGIN_PREFIX=/path/to/ros/plugin/prefix ./start_data_platform.sh
```

该前缀应包含 `share/ament_index/` 和 `lib/`。启动脚本会设置 `AMENT_PREFIX_PATH` 与 `LD_LIBRARY_PATH`，使 ROS 能找到插件及其动态库。遇到 `Could not load/open plugin with storage id 'mcap'`，检查的是本机插件和启动环境，不应直接认定源 bag 损坏。修改环境后需重启数据服务，再重新打开预览。


## ROS bag 转 LeRobot ACT 数据集

历史 ROS bag 数据集中的每个 `episode_0000/` 目录都是一个 MCAP bag。可用
`tools/rosbag_to_act/rosbag_to_lerobot.py`（随仓库发布，训练主机检出后即可使用）
将其转换为可供 ACT 训练使用的 LeRobot v3 数据集。转换只读取输入目录，不会修改原始 bag。

转换字段如下：

| LeRobot 字段 | ROS topic | 对齐方式 |
| --- | --- | --- |
| `observation.images.camera1` | `/camera1/image_h264`（优先）或 `/camera1/image_raw` | 与固定时间网格最近的图像 |
| `observation.images.camera2` | `/camera2/image_h264`（优先）或 `/camera2/image_raw` | 与固定时间网格最近的图像 |
| `observation.state` | `/joint_states` | 重排为关节 `1..6` 后的最近实际反馈 |
| `action` | 两个 position controller command topic | 不晚于该网格时刻的最新目标位置 |

`action` 必须来自控制器命令，不能以 `/joint_states` 代替；后者是存在滞后的实际反馈。

先做只读预检。相机源是 30 FPS，默认采样率与之对齐；数据量需要压缩时再降到 15 FPS：

```bash
cd ~/so101_hardware_cpp
source /opt/ros/humble/setup.bash
/home/nvidia/miniconda3/envs/lerobot/bin/python3 \
  robot_data_platform/tools/rosbag_to_act/rosbag_to_lerobot.py \
  /home/nvidia/lerobot_datasets/so101_dataset --dry-run
```

检查每个 episode 的 `frames` 是否接近 `duration_s * 8`。`skipped` 表示该采样时刻缺少
足够接近的相机、状态或历史命令；不要填零，应在正式转换时排除异常 episode。

正式转换会创建一个新的输出目录，输出目录必须不存在：

```bash
cd ~/so101_hardware_cpp
source /opt/ros/humble/setup.bash
/home/nvidia/miniconda3/envs/lerobot/bin/python3 \
  robot_data_platform/tools/rosbag_to_act/rosbag_to_lerobot.py \
  /home/nvidia/lerobot_datasets/so101_dataset \
  --output /home/nvidia/lerobot_datasets/so101_act_v1 \
  --repo-id local/so101_act_v1
```

若预检发现异常段，只转换指定 episode：

```bash
/home/nvidia/miniconda3/envs/lerobot/bin/python3 \
  robot_data_platform/tools/rosbag_to_act/rosbag_to_lerobot.py \
  /home/nvidia/lerobot_datasets/so101_dataset \
  --output /home/nvidia/lerobot_datasets/so101_act_clean_v1 \
  --repo-id local/so101_act_clean_v1 \
  --episodes 0 1 3 4
```

可用参数包括 `--fps`（1 到 30，默认 30）、`--task`（缺少 episode 任务时的备用任务名）和
`--max-image-skew-ms`（默认 20）、`--max-state-skew-ms`（默认 20）、`--max-command-age-ms`、
`--max-stereo-skew-ms`（左右目配对允许的最大时间差，默认 20）。

录制后可用 `tools/sync_check.py` 检查时间戳质量：

```bash
python3 robot_data_platform/tools/sync_check.py <bag 目录>
```

它会给出图像到最近 `/joint_states` 的偏移分布、左右目配对 skew 和按帧序号对齐的常值偏移。

LeRobot v3 将数据按分块保存，而不是每个 episode 一个目录。一个较小的数据集通常只会有
一个 Parquet 文件和每路相机一个 MP4；`meta/episodes/` 中的索引会将它们切分为各个 episode：

```text
so101_act_v1/
  meta/info.json
  meta/episodes/*.parquet
  data/chunk-000/file-000.parquet
  videos/observation.images.camera1/chunk-000/file-000.mp4
  videos/observation.images.camera2/chunk-000/file-000.mp4
```

转换后运行质量扫描，并在“数据管理”中回放双路视频，确认任务完成、画面清晰且没有碰撞、复位或示教中断：

```bash
/home/nvidia/miniconda3/envs/lerobot/bin/python3 \
  robot_data_platform/bridge/dataset_catalog.py quality \
  --root /home/nvidia/lerobot_datasets --dataset so101_act_v1
```

扫描中的 `error` 必须排除；`warning` 应人工复核。训练与部署必须保持关节顺序 `[1, 2, 3, 4, 5, 6]`、弧度单位、两台相机位置和图像预处理一致。更多转换语义见 [ROS bag 到 ACT](docs/ROSBAG_TO_ACT.md)。

## 数据管理

打开 `/#datasets` 后可以：

- 浏览 Dataset 和 Episode 元数据
- 同步播放两路相机视频
- 编辑审核状态、标签、负责人和备注
- 批量审核
- 执行数据质量扫描
- 下载视频和查看原始数据路径

审核信息只写入 `.lerobot-web/reviews.json`，不会改写原始 Parquet 或视频。

### 深度图显示

LeRobot 数据集中的 16 位单通道 PNG 和 TIFF 深度图会先读取完整整数值，再生成伪彩色显示，避免浏览器按普通 PNG 显示时把毫米深度压成接近黑色。零值保持黑色，JPEG、RGB PNG 和普通 8 位 PNG 沿用原来的显示方式。

可在 `meta/info.json` 的深度 feature 中设置显示范围；例如当前工作区最远约 1.5 米时：

```json
"observation.images.depth": {
  "dtype": "image",
  "shape": [720, 1280, 1],
  "info": {
    "is_depth_map": true,
    "depth_unit": "mm",
    "preview_range_m": [0.1, 1.5]
  }
}
```

此设置只控制配色，近处显示红色，远处显示蓝紫色，零值保持黑色。画面角落会显示米单位的范围，不修改原始毫米深度，也不按显示范围过滤数据。未设置时，按非零深度范围自动着色。已经编码成 MP4 的 `depth_preview` 使用生成时的配色，不会随此设置改变。

原始深度图面板默认开启「预览防抖」，仅平滑连续播放中较小的颜色变化；大幅变化和无效值立即显示，跳转或切换 Episode 时重置。可取消勾选查看未经平滑的配色。这只影响画面，不修正原始深度噪声，也不改变训练数据或 `depth_preview` 视频。

### 深度时序后处理

对于 `PickBread_depth` 这类已对齐 camera1 的毫米深度，可另外生成一份带时序约束的派生数据集：

```bash
/home/zju/miniconda3/envs/lerobot/bin/python3 tools/stabilize_depth_dataset.py \
  --source /home/zju/lerobot_datasets/PickBread_depth \
  --output /home/zju/lerobot_datasets/PickBread_depth_temporal
```

此工具在实际 uint16 毫米深度上做运动保护的时序滤波。RGB 光流或颜色变化、深度边界、较大的深度跳变、无效值和时间间断都会阻止历史累积；每个 Episode 独立重置。它不需要重新运行双目网络，但属于后处理，不是给网络增加时序训练损失，也不能纠正持续存在的距离偏差。低纹理区域的运动检测仍可能漏检，训练前应检查动态和遮挡片段。

输出保留其他数值列和 RGB 视频，更新深度 PNG、彩色预览、逐 Episode 与全局深度统计；原数据集保持不变。`meta/temporal_depth_report.json` 记录参数、源文件哈希、噪声对比和校验结果，`validation/temporal-comparison.mp4` 按 RGB／原深度／处理后深度并排显示。可加 `--evaluate 180`，先在独立的输出目录评估前 180 帧；评估输出不包含完整数据集索引。当前工具要求每个 Episode 独占一个完整数据 Parquet，RGB 为固定帧率。


## 导出通过审核的片段

「数据选集」页除了发布清单，还可以把已通过审核的 Episode 导出成一个新的 LeRobot v3 数据集：

1. 填写目标数据集名称（默认 `<原数据集>_approved`）。
2. 点击「导出已通过片段」。
3. 导出完成后新数据集出现在「数据资产」列表，可继续查看和审核。

新数据集是一份完整副本：自己的 `meta/info.json`、`meta/episodes`、`meta/tasks`、`meta/stats.json`、
`data/chunk-000/file-000.parquet`，以及按 Episode 重新拼接的两路相机视频。视频以 CRF 18 重新编码，
目的是让每段帧数与数据严格对齐（直接码流剪切会受关键帧间隔影响而漂移），导出脚本会用 `ffprobe`
逐路校验帧数，不一致则报错回滚。命令行也可单独使用：

```bash
/home/zju/miniconda3/envs/lerobot/bin/python3 \
  bridge/dataset_export.py --root ~/robot_datasets \
  --source so101_pick_box_v1 --target so101_pick_box_v1_clean \
  --episodes 0 3 5
```

## 局域网 HTTPS

浏览器 Web Serial 必须运行在安全上下文。完整启动脚本会调用 `robot_data_platform/start_robot.sh` 自动检测局域网 IP、生成证书并启用 HTTPS：

```bash
./start.sh
```

如需明确指定访问 IP：

```bash
HTTPS_HOST=192.168.1.50 ./start.sh
```

将 `robot_data_platform/.certs/robot-lan-ca.crt` 导入操作电脑的受信任根证书，然后访问脚本打印的 HTTPS 地址。

## 常用排查

```bash
# 检查串口
ls /dev/ttyACM* /dev/ttyUSB*

# 查看串口占用
fuser -v /dev/ttyACM0 /dev/ttyACM1

# 检查服务
curl -k https://localhost:5173/health

# 降低相机负载
CAMERA_FPS=15 CAMERA_WIDTH=640 CAMERA_HEIGHT=360 ./start.sh
```

Jetson 默认采用混合低延迟模式：控制与状态走 WebRTC DataChannel，视频保持摄像头
原生 MJPEG 并通过只保留最新帧的视频通道发送，避免 MJPEG → I420 → VP8 的二次
软件转码。需要在性能更强的平台测试纯 WebRTC 视频时可开启：

```bash
ENABLE_WEBRTC_VIDEO=1 RTC_VIDEO_FPS=15 RTC_VIDEO_BITRATE=1500000 ./start.sh
```

不要同时运行校准程序、独立机械臂驱动和网页遥操作，它们会争用串口。首次带实机运行时保持低速、小幅动作，并确保 Follower 周围没有障碍物。

## 项目结构

```text
bridge/
  camera_stream.py             旧版 OpenCV USB 相机采集（兼容保留）
  dataset_recorder.py          LeRobot Episode 录制
  lerobot_dataset_compat.py    LeRobot 0.4/0.5 兼容层
  dataset_catalog.py           数据集读取与质量扫描
  dataset_export.py            把指定 Episode 导出为新数据集
  teleop_robot.py              SO-101 串口驱动
frontend/                      Vue 3 网页
robot-server/                  API、WebSocket、WebRTC、录制协调
scripts/                       依赖安装和证书工具
start_robot.sh                 本机一键启动
start_data_platform.sh         仅数据平台启动（不接机械臂）
start_wifi_robot.sh            局域网 HTTPS 一键启动
../ros2_ws/src/so101_hardware/ SO-101 驱动（so101_driver 轻量节点 + ros2_control 插件）
../ros2_ws/src/robot_web_ros_bridge/   网页与 ROS2 控制桥
../start.sh                    完整 ROS2 + 网页启动入口
```


## 开发验证

```bash
cd frontend && npm run build
cd ../robot-server && npm test
npm run test:data
cd ..

/path/to/lerobot/bin/python3 -m unittest \
  bridge.test_dataset_recorder \
  bridge.test_lerobot_dataset_compat
```
