<!-- SPDX-License-Identifier: CC-BY-4.0 -->
<!-- Copyright (c) 2026 Mistpeach -->
<!-- Based on the CDR01 project by 0721Robotics (https://github.com/0721robotics/cdr01-project);
     modifications by the CDR01 v2 project. -->

# CDR01 v2（分发包）

推翻原版通讯协议、上下位机自成一对的复刻版：**运动控制/脚本命令语义照搬原作者**（轨迹与原版一致），
**通讯层全新设计**（单 BLE 连接、二进制帧+CRC16）。硬件不变：ESP32-S3 N16R8 直驱 6×SG90。

## 目录

```
cdr-01v2-Distribute/
├── README.md                   # 本文件
├── LICENSE                     # Apache-2.0（软件：firmware/ + host/）
├── NOTICE                      # 第三方归属与修改声明
├── LICENSES/
│   └── CC-BY-4.0.txt           # 文档许可全文
├── 00-技术栈与开发计划.md        # 技术栈决策 + 阶段计划
├── 01-通信协议规范.md            # V2 协议完整规范（帧/CRC/UUID/命令语法/T-Code/错误码）
├── firmware/                   # 下位机（PlatformIO 工程）
│   ├── include/config.h        #   全部可调参数集中在此
│   ├── src/                    #   V2Protocol / V2Transport / RobotController / DeltaRobot ...
│   ├── platformio.ini
│   └── README.md
├── host/                       # 上位机（Python + PySide6 + bleak）
│   ├── cdr01v2_host/           #   protocol / ble / csvloader / player / media / ui_main
│   ├── tests/run_tests.py      #   协议与调度自测
│   ├── requirements.txt
│   ├── run.bat                 #   Windows 一键启动
│   └── README.md
└── docs/
    ├── 02-上位机使用手册.md
    ├── 03-固件烧录与排障.md
    └── 04-联调验收清单.md
```

## 快速开始

### 上位机（手机网页，推荐）

直接用 Android Chrome 打开：

```
https://asuknnz.github.io/cdr-01-v2-github/
```

无需安装、无需 Wi-Fi，通过 Web Bluetooth 直连 ESP32-S3。
支持手动控制、预设动作、CSV 脚本播放、视频/音频同步、同步偏移与脚本体检。
使用说明见 [`web/README.md`](web/README.md)。

> 需要 HTTPS + Chrome（Web Bluetooth 的硬性要求）。iOS 需第三方浏览器（如 Bluefy），未完整验证。

#### 部署自己的网页副本

`web/` 目录是纯静态站点，已带 GitHub Actions 工作流（`.github/workflows/pages.yml`），
push 后自动发布；也可直接把 `web/` 丢到任意静态托管。

### 下位机（固件）

```bash
cd firmware
pio run -t upload        # 烧录（烧录前关闭占用串口的监视器）
pio device monitor       # 115200 查看日志
```

烧录后若停在下载模式，补一条复位：

```bash
esptool --port COMx --before no-reset --after watchdog-reset chip-id
```

详细步骤与排障见 `docs/04-固件烧录与排障.md`。

### 上位机（Python 桌面版，备用参考实现）

`host/` 保留为**桌面端备用实现与协议参考**，功能与网页版一致（BLE 连接、CSV 播放、mpv 视频同步、日志），
不随网页版一起迭代。

```bash
cd host
python -m pip install -r requirements.txt
python -m cdr01v2_host.main        # 或 Windows 下双击 run.bat
```

需要 Python 3.10+；视频同步需要 **libmpv**（Windows 放 `mpv-2.dll`）。
适合无浏览器环境、或需要与网页版对照排查协议问题时使用。

## 核心特性

- 单 BLE 连接，CMD（写）/ EVT（通知）双特征，帧 `CD 01 | SIDE | LEN | 命令文本 | CRC16`。
- 左右 6 通道独立（L0-L2 / R0-R2），单连接内按 SIDE 字段分侧。
- 原作者格式 CSV 直接播放；视频/音频作主时钟同步；L/R 独立驱动；心跳 + 自动重连（1/2/4/8/10s 退避）。
- 网页版额外提供：预设动作库（可导入导出 CSV）、脚本体检、同步偏移（±500ms）、同步诊断面板。
- 运动引擎/IK/插值/REPEAT/T-Code 照搬原版已移植代码，轨迹一致。

## 验证状态

- 固件：编译通过（Flash 约 15%）。
- 网页上位机：152+ 项自动化测试通过（协议 71 / 调度 25 / 预设 17 / 体检 24 / BLE 状态 8 / 发送队列 7 / 自动重连 10）。
- Python 上位机：协议/调度自测 5/5 通过。
- 实机 BLE 端到端已验收：`READY`、1Hz 心跳、双侧 JOINT 路由、`STOP`、VERSION 均正确。
- 已修复：BLE 回调内同步 notify 死锁、左右命令抢占互不干扰、SERVO LEDC 14 位、setMTU 时序、CH343 串口日志可见性。
- 待环境项：网页版在真机上的触屏拖动、MKV/HEVC 等浏览器不支持的容器、后台标签页调度限制。

## License

本分发包按工件类型分许可：

| 工件 | 许可 | 文件 |
| --- | --- | --- |
| 软件（`firmware/`、`host/`） | **Apache-2.0** | `LICENSE` |
| 文档（`*.md`） | **CC BY 4.0** | `LICENSES/CC-BY-4.0.txt` |

本项目的固件派生自 0721Robotics 的
[cdr01-firmware](https://github.com/0721robotics/cdr01-firmware)（Apache-2.0），
文档基于 [cdr-01](https://github.com/0721robotics/cdr01-project)。
各文件的修改说明见文件头 SPDX 注释与 `NOTICE`。

**本分发包是非官方衍生项目，与原作者无隶属关系，也未获其背书。**
