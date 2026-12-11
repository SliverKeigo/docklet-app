<p align="left">
  <img src="assets/icon.svg" width="72" height="72" alt="Docklet" />
</p>

# Docklet

跨平台桌面数据库客户端，支持 Oracle、PostgreSQL、MySQL / MariaDB 与 SQLite。

前端基于 [NSH](https://nsh.dev)（TSX + Tailwind），原生桥接层基于 Rust（`ext/docklet-native`），各数据库驱动以独立进程方式运行并通过 [docklet-driver-api](https://github.com/SliverKeigo/docklet-driver-api) 协议通信。

## 核心功能

- **多数据库独立驱动**：支持 Oracle、PostgreSQL、MySQL / MariaDB、SQLite。驱动在「设置 → 驱动」中按需手动安装与升级，不自动静默下载或更新，版本由用户自主掌控。
- **环境标签、筛选与防误操作**：支持为连接标记「开发 / 测试 / 预发 / 生产」环境与「只读保护」，侧边栏支持按环境一键筛选与右键复制连接；生产环境以醒目视觉区分且每次写入强制二次确认，只读连接拦截所有写入、导入与 DDL 操作。
- **SSH 隧道与 TLS/SSL 加密**：内置跨平台 OpenSSH 端口转发（私钥 / 密码认证）与 TLS/SSL 连接选项；保存的数据库与 SSH 密码使用 AES-256-GCM 加密存于本机跨平台 `docklet.db` + `docklet.key` 中（SQLite WAL 模式，不依赖单平台系统钥匙串）。
- **SQL 编辑器与工作区**：语法高亮、表/列/函数自动补全、格式化、多语句脚本与**多结果集标签（结果 1 / 结果 2 / …）**、**结果集本地即时筛选（支持 `列:值`）与列排序**、**选区实时统计（非空/去重/求和/均值/最大/最小）**、**执行计划（EXPLAIN / EXPLAIN ANALYZE）**、**SQL 常用片段（Snippets）**、查询历史、工作区标签重启自动恢复、命令面板快速切换（`⌘P`）与**跨表全局搜索（`⌘K`，支持结构/注释搜索与跨表数据反查）**。
- **表数据与结构管理**：分页浏览（带页缓存与下一页预取）、条件筛选与快捷 `WHERE`、行级增删改与手动/自动事务提交回滚、**右侧「行详情」竖排检视与内联编辑抽屉（`⌘I`）**、**`F2` 单元格单行快速编辑条（`Tab` 连续跳列）**、**选区实时统计**、**外键单元格右键一键跳转关联表**、**右键设为 `NULL`**、**JSON 格式化/压缩/语法校验查看器**、多方言 `INSERT` / CSV / JSON / Markdown 复制、**新建表向导**、**表结构对比（Schema Diff）与多方言迁移 SQL 生成**、CSV/Excel 批量导入与 SQL/CSV/Excel 流式导出。
- **交互式自动排版 ER 关系图**：基于 Sugiyama 分层、交叉最小化与正交避障走线并带鸦爪基数标注；支持点击高亮上下游关联路径、1/2 跳聚焦模式、搜索定位、卡片拖拽微调与响应式工具栏，支持导出 **2x Retina 高清 PNG**、**Markdown 文档（含 Mermaid 与字段明细）**、**SVG 矢量图**及复制 Mermaid 代码。
- **外观定制与手动应用更新**：「设置 → 外观」支持主题预设、深浅色、强调色、字体/字号/行距与表格密度实时预览；「设置 → 更新」支持手动检查 GitHub Releases、带进度条下载、SHA-256 校验与一键打开安装包升级（永不后台静默更新）。

## 关联仓库

| 仓库 | 说明 |
| --- | --- |
| [docklet-driver-api](https://github.com/SliverKeigo/docklet-driver-api) | 驱动 IPC 协议与共享类型定义 |
| [docklet-ext-oracle](https://github.com/SliverKeigo/docklet-ext-oracle) | Oracle 驱动（Go + godror / Instant Client） |
| [docklet-ext-postgres](https://github.com/SliverKeigo/docklet-ext-postgres) | PostgreSQL 驱动（纯 Rust） |
| [docklet-ext-mysql](https://github.com/SliverKeigo/docklet-ext-mysql) | MySQL / MariaDB 驱动（纯 Rust） |
| [docklet-ext-sqlite](https://github.com/SliverKeigo/docklet-ext-sqlite) | SQLite 驱动（纯 Rust，内置 SQLite） |

## 下载与发布

前往 [GitHub Releases](https://github.com/SliverKeigo/docklet-app/releases) 下载，或在应用内「设置 → 更新」手动检查并下载新版本。

推送 `v*` 标签（如 `git tag -a v0.1.1 -m "Release v0.1.1" && git push origin v0.1.1`）或在 GitHub Actions 手动触发 **Release** 工作流，即可自动构建并发布以下平台的安装包与 `SHA256SUMS.txt`：

- **macOS Apple Silicon (`arm64`)**：`.dmg` 安装镜像 / `.zip`
- **macOS Intel (`x86_64`)**：`.dmg` 安装镜像 / `.zip`
- **Windows (`x64`)**：`*-setup.exe` 安装程序 / `.zip` 便携版

## 开发与测试

需要安装 Rust 工具链与 `nsh` CLI：

```sh
nsh check                 # 编译 docklet-native 并做 TypeScript 类型检查
nsh test                  # 运行 Rust 单元测试与全部无头 UI / SQL 方言测试
nsh run --target macos    # 启动 macOS 桌面应用（也支持 windows / linux）
```

刷新内置手动驱动目录（从各驱动 GitHub 最新 Release 读取 `driver.json` 与 SHA-256）：

```sh
python3 scripts/update_registry.py
```

## License

[MIT](./LICENSE)
