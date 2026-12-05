# CDR-01 v2 手机网页控制器

用 **Android Chrome** 打开一个网址，通过 **Web Bluetooth** 直连 ESP32-S3（广播名 `CDR01v2`）。
不需要装 App，不需要 Wi-Fi，不需要路由器，也不经过任何服务器——蓝牙数据只在手机和设备之间传输。

> 状态：**P2 / P3 / P6 已完成**（连接、协议、部署文件）。虚拟摇杆（P4）与预设动作面板（P5）待实现。

---

## 目录结构

```
web/
├── index.html                  # 单页界面
├── manifest.json               # PWA 清单（添加到主屏幕）
├── service-worker.js           # 离线缓存
├── package.json                # 仅用于 node 跑单测，浏览器不加载
├── assets/
│   ├── css/style.css           # 深色移动端样式
│   ├── js/
│   │   ├── protocol.js         # 帧编解码 / CRC16 / 流式解析 / MTU 分片
│   │   ├── ble.js              # Web Bluetooth 连接与收发
│   │   └── app.js              # DOM 装配
│   └── icons/                  # PWA 图标
└── tests/
    ├── protocol.test.js        # 71 项协议单测
    └── vectors.json            # 由 Python 上位机生成的对照向量
```

---

## 一、部署到 GitHub Pages

### 1. 推送代码

仓库根目录已经包含 `.github/workflows/pages.yml`，它只发布 `web/` 目录。

```bash
git add web .github/workflows/pages.yml
git commit -m "feat(web): 手机 BLE 控制器（P2/P3/P6）"
git push origin main
```

### 2. 开启 Pages

1. 打开仓库页面 → **Settings** → 左侧 **Pages**
2. **Build and deployment** → **Source** 选 **GitHub Actions**
3. 回到 **Actions** 标签，等 `Deploy web controller to GitHub Pages` 跑完（约 1 分钟）

### 3. 拿到固定网址

形如：

```
https://<你的用户名>.github.io/cdr-01-v2-github/
```

以后手机只要打开这个网址即可。**必须用 HTTPS**，Pages 默认就是。

> 如果你不想放进 `web/` 子目录，也可以新建一个只放 `web/` 内容的仓库，Pages 选 "Deploy from a branch → main / (root)"，效果一样。

---

## 二、手机使用

1. ESP32-S3 上电，自动广播 `CDR01v2`（串口会打印 `BLE advertising started (CDR01v2)...`）
2. Android 手机用 **Chrome** 打开上面的网址
3. 点 **连接 CDR01v2** → 系统弹出设备选择器 → 选中 `CDR01v2`
4. 连上后状态卡应显示：链路「已连接」、心跳「就绪」→ 之后每秒变 `正常 1Hz`
5. 用「自检」区的按钮验证通路：版本 / 电量 / 回中 / 中位

**不要**先去系统蓝牙设置里配对——Web Bluetooth 走浏览器自己的设备选择器，提前配对反而可能干扰。

---

## 三、离线使用

页面加载过一次后，Service Worker 会缓存全部资源。之后即使断网（飞行模式+蓝牙除外），
只要页面能打开、蓝牙可用，控制功能不受影响。

添加到主屏幕：Chrome 菜单 → **添加到主屏幕**。

> 改了前端文件后，记得把 `service-worker.js` 里的 `CACHE_VERSION` 加一，否则手机可能继续用旧缓存。

---

## 四、本地开发与测试

```bash
# 协议单测（Node 18+）
cd web && npm test        # 或 node tests/protocol.test.js

# 本地预览：localhost 属于安全上下文，可以用 Web Bluetooth
python -m http.server 8000
# 浏览器打开 http://localhost:8000
```

> `file://` 直接双击打开**不行**：Chrome 在 `file://` 下不提供 Web Bluetooth。

---

## 五、故障排除

| 现象 | 原因与处理 |
| --- | --- |
| 连接按钮是灰的，写「当前环境不支持」 | 不是 HTTPS，或浏览器不是 Chrome（iOS Safari 完全不支持 Web Bluetooth） |
| 点连接后弹窗里看不到 `CDR01v2` | ① 固件没在广播：看串口有没有 `BLE advertising started (CDR01v2)`；② 手机离太远；③ 设备已被另一台手机/电脑连着——先断开那边 |
| 连上后 3 秒提示「链路异常」 | 固件应每秒发一条 `HB`。没收到说明连接已被占用或固件卡住，断开重连一次 |
| 发命令没反应，日志无 `[L]/[R] OK` | 看串口有没有 `Received Command:`；有就说明帧到了，检查命令拼写与参数个数 |
| 日志出现 `ERR WORKSPACE` | 坐标超出工作空间（x/y 圆形半径 ≤ 20mm、z ≤ ±15mm），把百分比降到 ±100 以内并注意对角方向 |
| 日志出现 `ERR POSITION_UNKNOWN` | 冷启动直接发了 `LINE`/`REPEAT_LINE`。先发 `POINT 0 0 0 300` 建立当前位置 |
| 日志出现 `ERR CRC` / `ERR FRAME` | 帧损坏。检查是否有别的程序在同一个特征上乱写；正常情况下不该出现 |
| 手机和电脑都想连 | 固件当前是单连接模式：谁连着谁控制，另一端会连不上。先断开一端再连另一端 |

---

## 六、协议要点（实现时请勿自行修改）

帧格式与固件 `V2Protocol.cpp`、上位机 `protocol.py` 完全一致：

```
CD 01 | FIELD(1) | LEN(2B LE) | payload[LEN] | CRC16(2B LE)
CRC-16/CCITT-FALSE（0x1021 / 0xFFFF / 不反转），覆盖 FIELD+LEN+payload
```

| 项 | 值 |
| --- | --- |
| 广播名 | `CDR01v2` |
| Service | `b4a00001-3f21-4c8e-9d5a-6b7e0f1a2c3d` |
| CMD（写） | `b4a00002-3f21-4c8e-9d5a-6b7e0f1a2c3d` |
| EVT（通知） | `b4a00003-3f21-4c8e-9d5a-6b7e0f1a2c3d` |
| SIDE | `0` 双侧 / `1` 左 / `2` 右 |
| EVT TYPE | `1` 响应 / `2` 心跳 |
| payload 上限 | 240 字节，总帧长 ≤ 247 |

坐标是**百分比**：`x,y ∈ [-100,100] → ±20mm`，`z ∈ [-100,100] → -33±15mm`，
有效范围需满足 `√(x²+y²) ≤ 100`（圆形，不是方形）。
