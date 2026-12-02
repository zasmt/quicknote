<div align="center">

<img src="assets/app-icon.png" width="112" alt="速记 logo" />

# 速 记 · QuickNote

**按一个键，笔记本就在你面前。**

一款为 Windows 打造的极速记事本 —— 全局快捷键秒开，文字与截图随手记，写完自动保存。

<br />

[![Tauri](https://img.shields.io/badge/Tauri-2-24C8DB?style=for-the-badge&logo=tauri&logoColor=white)](https://tauri.app)
[![Rust](https://img.shields.io/badge/Rust-SQLite-DEA584?style=for-the-badge&logo=rust&logoColor=black)](https://www.rust-lang.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-Tiptap-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Windows](https://img.shields.io/badge/Windows-10%20%7C%2011-0078D4?style=for-the-badge&logo=windows11&logoColor=white)](#-安装)
[![License](https://img.shields.io/badge/License-GPL--3.0-2EA44F?style=for-the-badge)](LICENSE)

<br />

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/dark-drawer.png" />
  <img src="docs/screenshots/light-drawer.png" width="760" alt="速记界面:左侧是编辑区,右侧抽屉按颜色列出所有记录" />
</picture>

<sub>右侧抽屉默认收起，点一下才弹出 · 标题可上色 · 深色 / 浅色自动跟随系统</sub>

</div>

<br />

## ✨ 特性

| | |
|---|---|
| ⚡ **秒开** | 常驻托盘 + 预创建隐藏窗口，按 `Ctrl+Alt+N` 立刻弹出并聚焦到光标，再按一次收起。快捷键可自定义 |
| 📝 **像记事本一样** | 打开就是空白页，没有工具栏、没有"保存"按钮。粘贴一律按纯文本，不会把网页格式带进来 |
| 🖼️ **文字 + 图片** | `Ctrl+V` 贴截图、拖入图片文件，相同图片自动去重 |
| 🗂️ **抽屉目录** | 第一行自动成为标题；按修改时间排序；可给标题上色，一眼分类 |
| 🕒 **时间完整** | 每条记录保存创建时间与修改时间，精确到秒（悬停可见带时区的 ISO 8601） |
| 🛡️ **稳** | SQLite WAL + 同步写入；输入后立刻收起、断电、崩溃都不丢已输入的内容；数据库损坏会自动从备份恢复 |
| 🔒 **离线、私密** | 不联网、不加载任何远程内容，数据只存在本机；严格 CSP，前端只有最小权限 |
| 🪶 **小** | 安装包 **1.82 MB**，程序本体 **4.53 MB** |

## 📊 实测性能

> release 版，i7-11800H / 16 GB / Windows 11。脚本见 [`scripts/e2e`](scripts/e2e)，完整口径与解释见[项目文档 · 系统设计 · 第 11 章](docs/项目文档.md)。

| 场景 | 实测 | 设计目标 |
|---|---:|---:|
| 按热键 → 光标可输入 | **24 ms**（p95 28 ms） | ≤ 100 ms |
| 双击图标冷启动 → 窗口出现 | **433 ms** | ≤ 800 ms |
| 程序已在托盘，再双击 → 窗口出现 | **51 ms** | ≤ 300 ms |
| 单次保存（1000 字 + 3 图） | **1.9 ms** | < 20 ms |
| 1000 条记录，首次展开抽屉 | **44 ms** | < 100 ms |
| 常驻内存（隐藏态） | **92 MB**（私有）· 320 MB（工作集）¹ | ≤ 120 MB |

<sub>¹ 工作集会把多个 WebView2 进程共享的系统页重复计入，私有口径才是应用独占的增量（也是任务管理器"内存"列的口径）。按设计文档原文的"工作集"口径目前**未达标**，详见设计文档 11.1。</sub>

## 📦 安装

> 目前没有发布 Release，需要自行构建安装包（见下方[构建](#-构建与开发)）。

安装包是 NSIS，**按用户安装、不需要管理员权限**，卸载时会一并清理开机自启项。

- **Windows 11** 自带 WebView2；**旧版 Windows 10** 没有时，安装包会联网下载。
- 安装包未做代码签名，第一次运行 Windows 会提示"已保护你的电脑"，点 **更多信息 → 仍要运行** 即可。
- 数据保存在 `%LOCALAPPDATA%\com.quicknote.app\`。**备份请复制整个目录**（含 `-wal` 文件）。

## ⌨️ 快捷键

| 按键 | 作用 |
|---|---|
| `Ctrl` `Alt` `N` | **全局**：唤出 / 收起窗口（可在设置里更换） |
| `Ctrl` `N` | 新建空白记录 |
| `Ctrl` `L` | 展开 / 收起抽屉（`↑` `↓` 选择，`Enter` 打开，`Delete` 删除） |
| `Esc` | 先关弹层 → 再关抽屉 → 最后收起窗口 |
| 右键抽屉里的记录 | 设置颜色 / 删除 |

关闭按钮 `×` 只是收起，程序留在托盘；**真正退出请用托盘菜单的「退出」**。

## 🏗️ 架构

```mermaid
flowchart LR
    K([全局热键]) --> R
    subgraph P[quicknote.exe · 常驻托盘]
        direction LR
        R[Rust 核心<br/>窗口 · 热键 · 托盘 · 单实例] -->|IPC| W
        R --> D[(SQLite · WAL)]
        R --> I[图片文件<br/>哈希命名 · noteimg 协议]
        W[WebView2 页面<br/>Tiptap 编辑器 · 抽屉 · 状态栏]
    end
```

- **后端**：Tauri 2 + Rust，`rusqlite`（bundled）直接管理 SQLite，图片落盘、按内容哈希去重，经自定义 `noteimg://` 协议供页面读取（文件名白名单，杜绝路径穿越）。
- **前端**：Vite + 原生 TypeScript（不用框架），Tiptap 2.x 精简扩展集 —— 只有段落、换行、撤销、图片，没有 Markdown 快捷输入。
- **质量**：Rust 单测 50 个 · 前端单测 43 个 · 端到端 104 项检查（驱动真实 exe，含真实鼠标点击与安装 / 卸载全流程）。

## 🔧 构建与开发

需要：Rust（MSVC）、Node.js、Windows SDK、WebView2。

```powershell
npm install
npm run tauri dev          # 开发运行
npm run tauri build        # 构建 exe + NSIS 安装包（打包需能访问 GitHub）
npm test                   # 前端单测        ·  cargo test --manifest-path src-tauri/Cargo.toml --lib  后端单测
npm run e2e                # 端到端测试
```

更多（端到端测试的安全设计、性能度量、网络环境、目录结构）见 **[项目文档 · 开发指南](docs/项目文档.md)**。

## 📚 文档

所有文档合并在一份 **[项目文档](docs/项目文档.md)** 里，分三部分：

| 部分 | 内容 |
|---|---|
| 第一部分 · 项目现状与交接 | 当前进度、实测数据、待办、已知坑、人工验证清单 |
| 第二部分 · 开发指南 | 环境与命令、测试与度量、安装与卸载、目录结构 |
| 第三部分 · 系统设计 | 需求、选型与决策记录、架构、数据与接口、风险、**实测数据** |

## 📄 许可

[GPL-3.0](LICENSE)
