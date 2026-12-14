# AfroCE

**开源 EMC 传导骚扰（Conducted Emission, CE）测试工作台与接收机控制软件**  
**An Open-Source EMC Conducted Emission (CE) Test Workbench & Receiver Control Software**

> 本项目采用 **[GNU AGPL-3.0](LICENSE) 与[商业双许可](COMMERCIAL_LICENSE.md)** 模式发布：遵循 AGPL-3.0 可免费使用与开源二次开发；如需闭源分发、OEM 白标售卖或集成至闭源商用系统，请另行获取商业授权。  
> Dual-licensed under **[GNU AGPL-3.0](LICENSE)** and a **[Commercial License](COMMERCIAL_LICENSE.md)**. Free to use and modify under AGPL-3.0; a separate commercial license is required for closed-source distribution, OEM rebranding, or proprietary integration.

---

## 作者的话 / About This Project

**中文说明**  
AfroCE 是我在兴趣驱使下，借助 AI 辅助开发完成的一款 EMC 传导骚扰（CE）测试软件。目前我已在实机上完成了 **R&S ESU** 与 **R&S ESR** 的联调测试，确认仪器控制稳定可用，测试结果与同类软件比对一致无误，且曲线分辨率与绘图细腻度表现更加出色。由于 GPT 订阅到期现在只剩 Team 版、老是被 5 小时额度限制，再加上近期实在没什么时间继续开发，因此决定先暂停一段时间。与其放着吃灰，不如将完整代码整理开源出来，分享给有需要的工程师、实验室和开发者使用或继续改进。

**English Note**  
AfroCE is a hobbyist EMC Conducted Emission (CE) test workbench that I built out of personal interest with AI assistance. I have already debugged and verified real-hardware control on **R&S ESU** and **R&S ESR** receivers — measurement results align accurately with conventional test software, with noticeably cleaner and higher-resolution trace curves. Since my GPT subscription expired leaving only a Team plan that constantly hits 5-hour usage limits — combined with having little spare time recently — I decided to pause active development for a while and open-source the full codebase so anyone who needs it can use it directly or build upon it.

> **免责与合规声明 / Disclaimer & Compliance Notice**：
> - 使用者需自行负责测试仪器、LISN 与线缆因子的计量校准，并依据适用的 CISPR / EN / FCC / GB 等标准核验正式合规报告。
> - 软件内置的曲线微调与校准因子重算工具仅用于工程仿真、教学演示、故障排查及合法校准因子修正，**严禁用于篡改或伪造正式合规检测原始数据**；任何由违规使用产生的法律与合规责任均由使用者自行承担，项目作者与贡献者不承担任何连带责任。
> - Users are solely responsible for instrument/transducer calibration and verifying compliance reports against applicable standards. Built-in trace editing and factor recalculation tools are provided strictly for engineering simulation, educational demonstration, troubleshooting, and legitimate calibration-factor correction — never for falsifying formal compliance test records.

---

## 相比传统同类测试软件的优势 / Key Advantages

与市面上常见的传统桌面测试软件相比，AfroCE 在架构与体验上着重做了以下改进：

- **现代化高刷频谱交互 / Modern High-FPS Spectrum UI**：基于 React + TypeScript + 双层 HiDPI Canvas 构建，大点数频谱渲染、缩放、多曲线叠加对比、自动/手动标峰与曲线核查流畅直观，告别老旧界面卡顿。
- **轻量化与低部署门槛 / Lightweight & Clean Deployment**：采用本地 FastAPI + WebView2 架构，支持打包为单文件 Windows EXE，无需复杂的传统数据库服务或重型运行环境，也支持浏览器直接访问。
- **多通信接口统一兼容 / Unified Multi-Interface Instrument Control**：原生整合 64 位 VISA、32 位 VISA / NI-488.2 桥接、Prologix 兼容 USB-GPIB 串口以及网口 TCP SCPI-RAW，兼顾老旧 GPIB 仪器与新款网口接收机。
- **高清矢量报告与丰富导出格式 / Vector-Grade Reports & Multi-Format Export**：内置高清矢量 A4 报告预览与原生打印/另存 PDF，并支持导出 **PDF、Word (`.docx`)、8K PNG、Excel (`.xlsx`)、CSV、Trace TXT、JSON**，避免低清位图报表模糊问题。
- **开放透明与离线可回放 / Open Storage & Offline Replay**：默认使用标准明文 SQLite（可选自定义 SQLCipher 密钥），支持离线波形回放与模拟调试，无硬件时也可复盘数据、核对限值或开展二次开发。

---

## 核心功能 / Core Features

- **双模式工作台**：支持连接真实 EMI 接收机进行预扫、单点实时终测、一键/批量自动终测与宏脚本，也支持离线回放与模拟预扫联调。
- **多型号接收机支持**：
  - **Rohde & Schwarz**：`ESR`、`ESU`（**已完成实机调试验证，控制稳定、读数比对一致**）、`ESCI`（NI/Keysight VISA、32 位 VISA/NI-488.2 桥接、Prologix 兼容 USB-GPIB 串口）、`ESW`（TCP SCPI-RAW 网口）。
- **限值与因子库**：内置常见标准限值，支持 `.lmt`（限值）与 `.fct`（LISN / 线缆 / 限幅器 / 放大器 / 滤波器等因子）独立文件管理，以及 SPE/REC 测试方案（Configure）导入导出。
- **历史档案管理**：支持多维检索、曲线叠加对比、批量编辑与合并、回收站恢复，并兼容导入历史 CE JSON 档案及传统 Paradox `.DB` 传导电压记录。
- **独立桌面封装**：支持通过 PyInstaller + pywebview (Edge WebView2) 构建单文件 Windows EXE。

---

## 目录结构 / Project Structure

```text
AfroCE/
├── src/                      # React 19 + TypeScript 前端工作台源码
├── tests/                    # 前端 Vitest 单元测试
├── backend/
│   ├── app/                  # FastAPI + Uvicorn 后端服务、仪器驱动、档案与报告导出
│   ├── receiver_legacy/      # 底层 VISA/GPIB 与 R&S ESR/ESU/ESCI SCPI 模块
│   ├── tests/                # 后端 unittest 单元测试
│   ├── run_server.py         # 本地后端服务启动入口
│   ├── requirements.txt      # Python 依赖声明
│   ├── requirements.lock.txt # 锁定依赖版本
│   └── requirements-dev.txt  # 桌面打包与 PDF 渲染测试依赖
├── desktop_exe/              # pywebview Windows 桌面窗口启动器与图标生成
├── tools/
│   └── gpib32.cs             # 32 位 VISA / NI-488.2 桥接器 C# 源码（Windows 构建时编译）
├── build_exe.py              # 单文件 Windows EXE 构建脚本
├── bundle_offline.py         # 带固定版 WebView2 运行时的离线发布包组装脚本
├── LICENSE                   # GNU AGPL-3.0 开源协议
├── COMMERCIAL_LICENSE.md     # 商业授权与双许可说明
└── README.md
```

---

## 快速开始 / Quick Start

### 环境要求

- **Node.js** 20+（推荐 22/24）
- **Python** 3.12+（推荐 3.13）
- Windows 打包独立 EXE 需额外安装 `pyinstaller`、`pywebview`，且系统具备 .NET Framework 4.x `csc.exe`（Windows 自带）

### 1. 安装前端依赖并构建

```powershell
npm ci
npm run build
```

### 2. 创建 Python 虚拟环境并安装后端依赖

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r backend\requirements.lock.txt
```

### 3. 启动运行

**方式 A：同源生产模式（推荐）**

```powershell
python backend\run_server.py --host 127.0.0.1 --port 8765
```

浏览器访问 `http://127.0.0.1:8765/`（API 文档位于 `http://127.0.0.1:8765/docs`）。

**方式 B：前后端热更新开发模式**

```powershell
# 终端 1：启动后端
python backend\run_server.py --host 127.0.0.1 --port 8765

# 终端 2：启动 Vite 开发服务器（自动代理 /api）
npm run dev
```

**方式 C：启动桌面窗口（需安装 `pywebview`）**

```powershell
python desktop_exe\launcher.py
```

> 如需启用模拟预扫联调模式，可追加参数 `--simulation --db-path <临时库路径>`。

---

## 运行测试 / Running Tests

```powershell
# 前端类型检查与单元测试
npm run typecheck
npm run test

# 后端单元测试（含 PDF 渲染视觉测试需安装 backend/requirements-dev.txt）
python -m pip install -r backend\requirements-dev.txt
python -m unittest discover -s backend\tests -v
```

---

## 环境变量说明 / Environment Variables (Optional)

| 环境变量 | 说明 |
| :--- | :--- |
| `AFROCE_DB_PATH` | 自定义主 SQLite 工作库路径（默认位于 `%LOCALAPPDATA%\AfroCE\sim_records.sqlite3`） |
| `AFROCE_ARCHIVE_ROOT` | 自定义历史档案目录路径（默认项目根目录下的 `CE测试档案`） |
| `AFROCE_CURVE_ROOT` | 自定义 `.lmt` / `.fct` / `configures` 根目录 |
| `AFROCE_PDF_FONT` | 自定义后端 PDF 报告中文字体路径（`.ttf` / `.otf` / `.ttc`） |
| `AFROCE_WEBVIEW_STORAGE` | 自定义桌面端 WebView2 缓存目录 |
| `AFROCE_ARCHIVE_KEY` | 可选：设置自定义 SQLCipher 密钥以启用数据库加密（需额外安装 `sqlcipher3`）；未设置时默认使用标准明文 SQLite |

---

## 构建 Windows 独立 EXE / Building Windows Executable

```powershell
python -m pip install pyinstaller pywebview
python build_exe.py
```

构建产物默认输出至 `release/AfroCE-v<版本号>.exe`。如需制作包含固定版 WebView2 的离线发布包，请运行 `python bundle_offline.py --help` 查看参数说明。

---

## 开源协议与商业双许可 / License

本项目采用 **GNU AGPL-3.0 + 商业双许可（Dual Licensing）** 模式：

- **开源使用**：遵循 [GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE)。如果对代码进行修改并对外分发，或通过网络提供服务，必须同步以 AGPL-3.0 公开完整源码。
- **商业授权**：如需闭源二次开发、白标/OEM 商业分发、集成至闭源 LIMS/仪器配套软件或获取商业技术支持，请参阅 [COMMERCIAL_LICENSE.md](COMMERCIAL_LICENSE.md) 联系获取商业授权。
- **贡献说明**：提交 PR 即视为同意项目维护者将贡献内容同时纳入 AGPL-3.0 与商业双许可发布体系。
