<p align="left">
  <img src="assets/icon.svg" width="72" height="72" alt="Docklet" />
</p>

# Docklet

跨平台桌面数据库客户端，支持 Oracle、PostgreSQL、MySQL / MariaDB、SQL Server、SQLite 与 Redis / Valkey。

前端基于 [NSH](https://nsh.dev)（TSX + Tailwind），原生桥接层基于 Rust（`ext/docklet-native`），各数据库驱动以独立进程方式运行并通过 [docklet-driver-api](https://github.com/docklet-db/docklet-driver-api) 协议通信。

## 核心功能

- **多数据库独立驱动**：支持 Oracle、PostgreSQL、MySQL / MariaDB、Microsoft SQL Server、SQLite 与 Redis / Valkey。驱动在「设置 → 驱动」中按需手动安装与升级，不自动静默下载或更新，版本由用户自主掌控。
- **Redis 键浏览器与命令终端**：侧边栏直显 `db0`–`db15` 与各库键数量，点击直入专属键浏览器：支持按模式 `SCAN` 渐进扫描、平铺 / `:` 前缀分层视图、按类型筛选，内置 String（含 JSON 格式化/压缩并自动保留原 TTL）/ Hash / List / Set / ZSet / Stream 全类型可视化增删改、新建键、修改 TTL 与重命名；同时支持多行 Redis 命令终端、命令补全、只读保护与生产写入确认。
- **连接组织、环境标签与防误操作**：支持为连接设置业务/项目分组并一键筛选、右键**置顶收藏常用表**（同步优先排入 `⌘P`）、支持「开发 / 测试 / 预发 / 生产」环境标签与「只读保护」；生产环境以醒目视觉区分且每次写入强制二次确认，只读连接拦截所有写入、导入与 DDL 操作。
- **SSH 隧道、TLS/SSL 与跨设备迁移**：支持新建连接直接粘贴 `postgres://` / `mysql://` / `oracle://` / `mssql://` / `sqlserver://` / `sqlite://` / `redis://` / `rediss://` / `jdbc:...` URI 一键拆填字段；内置跨平台 OpenSSH 端口转发（私钥 / 密码认证）与 TLS/SSL 连接选项；保存的密码使用 AES-256-GCM 加密存于本机跨平台 `docklet.db` + `docklet.key` 中，并可在「设置 → 通用」导出/导入连接备份（支持仅导出配置或 PBKDF2-HMAC-SHA256 + AES-256-GCM 口令加密含密码迁移）。
- **SQL 编辑器与工作区**：增量语法高亮、五方言表/列/函数/CTE/派生子查询/`JOIN ON` 外键关联与 `INSERT` 去重自动补全、**`⌘+Click` / `F12` 一键跳转到表结构或存储过程源码定义**、**原生查找与替换（`⌘F` / `⌘⌥F`，支持大小写/全词/正则/选区范围）**、**`⌘/` 快捷行注释/取消注释**、格式化、**SQL 报错行红色高亮与一键跳转定位（支持五方言行号/位置解析）**、**SQL 绑定参数（`:id` / `$1` / `?`）运行自动弹窗填值与预览**、多语句脚本与**多结果集标签（结果 1 / 结果 2 / …）**、**查询结果固定快照与逐行逐格差异对比（Result Diff，高亮新增/删除/修改值并支持一键复制差异报告）**、**结果集本地即时筛选（支持 `列:值`）、列排序、宽表列显隐与左侧固定列（Pin Column）**、**选区实时统计（非空/去重/求和/均值/最大/最小）**、**一键复制选区为 `INSERT` / `UPDATE` / `SQL IN (...)` 条件**、**执行计划（EXPLAIN / EXPLAIN ANALYZE）**、**SQL 常用片段（Snippets）**、查询历史、工作区标签重启自动恢复、命令面板快速切换（`⌘P`，覆盖表/视图/存储过程/函数/程序包/序列/触发器与扩展命令）与**跨表全局搜索（`⌘K`，支持结构/注释搜索与跨表数据反查）**。
- **表数据与数据库对象管理**：左侧树直览表、视图及**存储过程 / 函数 / 程序包 / 序列 / 触发器**并支持只读源码/DDL 标签页查看与一键载入新建查询；表/视图右键支持一键**生成五方言 `SELECT` / `COUNT(*)` / `INSERT` / `UPDATE` / `DELETE` SQL 模板（带真实列与主键 WHERE 防护）**；表数据分页浏览（带页缓存与下一页预取）、条件筛选与快捷 `WHERE`、**宽表列显隐与左侧固定列（Pin Column）**、行级增删改与手动/自动事务提交回滚、**右侧「行详情」竖排检视与内联编辑抽屉（`⌘I`，含 Unix 秒/毫秒时间戳自动解析预览）**、**`F2` 单元格单行快速编辑条（`Tab` 连续跳列）**、**选区实时统计**、**外键单元格右键一键跳转关联表**、**右键设为 `NULL`**、**JSON 格式化/压缩/语法校验查看器**、多方言 `INSERT` / **`SQL IN (...)`** / CSV / JSON / Markdown 复制、**新建表向导**、**窗口拖放直开 `.sql` / `.sqlite` / `.csv` / `.xlsx`**、CSV/Excel 批量导入与 SQL/CSV/Excel 流式导出。
- **可扩展的外部工具插件体系（`ext`）**：主程序保持轻量核心，ER 关系图（`docklet-ext-er`）、表结构对比（`docklet-ext-schema-diff`）、表数据对比与同步（`docklet-ext-data-diff`）、可视化执行计划诊断（`docklet-ext-explain`）、SQL 安全与性能审查（`docklet-ext-sql-lint`）、查询结果图表可视化（`docklet-ext-chart`）、数据字典导出（`docklet-ext-doc`）、测试数据生成（`docklet-ext-mock-data`）、实体类代码生成（`docklet-ext-codegen`）等低频/重型能力均以独立外部扩展进程按需接入；「设置 → 扩展」提供统一去重列表、关键词搜索、状态页签（全部 / 已安装 / 未安装 / 可更新）、分类筛选与折叠详情抽屉，未安装时不占用安装包体积与界面空间。
- **外观定制与手动应用更新**：「设置 → 外观」支持主题预设、深浅色、强调色、字体/字号/行距与表格密度实时预览；「设置 → 更新」支持手动检查 GitHub Releases、带进度条下载、SHA-256 校验与一键「安装并重启」自动替换升级（macOS 原子替换 `.app` 并自动重启，Windows 自动等待退出后拉起安装向导；永不后台静默更新）。

## 关联仓库

| 仓库 | 类型 | 说明 |
| --- | --- | --- |
| [docklet-driver-api](https://github.com/docklet-db/docklet-driver-api) | 协议 | 驱动 IPC 协议与共享类型定义 |
| [docklet-ext-oracle](https://github.com/docklet-db/docklet-ext-oracle) | 数据库驱动 | Oracle 驱动（纯 Go `go-ora`，无需 Instant Client） |
| [docklet-ext-postgres](https://github.com/docklet-db/docklet-ext-postgres) | 数据库驱动 | PostgreSQL 驱动（纯 Rust，无需 `libpq`） |
| [docklet-ext-mysql](https://github.com/docklet-db/docklet-ext-mysql) | 数据库驱动 | MySQL / MariaDB 驱动（纯 Rust `rustls`，无需 `libmysqlclient`） |
| [docklet-ext-mssql](https://github.com/docklet-db/docklet-ext-mssql) | 数据库驱动 | Microsoft SQL Server 驱动（纯 Go `go-mssqldb`，无需 ODBC / FreeTDS） |
| [docklet-ext-sqlite](https://github.com/docklet-db/docklet-ext-sqlite) | 数据库驱动 | SQLite 驱动（纯 Rust，内置 SQLite 3） |
| [docklet-ext-redis](https://github.com/docklet-db/docklet-ext-redis) | 数据库驱动 | Redis / Valkey 驱动（纯 Rust RESP2/RESP3 + TLS，支持 ACL 与流水线键浏览） |
| [docklet-ext-er](https://github.com/docklet-db/docklet-ext-er) | 可选功能扩展 | 交互式自动排版 ER 关系图（Sugiyama 排版 + 高清 PNG / SVG / Markdown / Mermaid 导出） |
| [docklet-ext-schema-diff](https://github.com/docklet-db/docklet-ext-schema-diff) | 可选功能扩展 | 表结构对比与五方言迁移 SQL 生成 |
| [docklet-ext-data-diff](https://github.com/docklet-db/docklet-ext-data-diff) | 可选功能扩展 | 跨库/跨模式表数据逐行比对与五方言 `INSERT` / `UPDATE` / `DELETE` 同步 SQL 生成 |
| [docklet-ext-explain](https://github.com/docklet-db/docklet-ext-explain) | 可选功能扩展 | 可视化执行计划树、成本/耗时占比与全表扫描风险诊断（Oracle / PG / MySQL / SQL Server / SQLite） |
| [docklet-ext-sql-lint](https://github.com/docklet-db/docklet-ext-sql-lint) | 可选功能扩展 | 五方言 SQL 静态安全与性能审查（无 WHERE 删改、索引失效、金额用浮点、缺主键建表、Oracle IN 1000 项限制等） |
| [docklet-ext-chart](https://github.com/docklet-db/docklet-ext-chart) | 可选功能扩展 | 查询结果一键可视化图表（柱状/横向条形/折线/环形占比图 + 高清 PNG / 矢量 SVG / 离线 HTML 报表导出） |
| [docklet-ext-doc](https://github.com/docklet-db/docklet-ext-doc) | 可选功能扩展 | 全模式数据字典导出（Markdown 与带目录搜索的离线单文件 HTML） |
| [docklet-ext-mock-data](https://github.com/docklet-db/docklet-ext-mock-data) | 可选功能扩展 | 确定性五方言智慧测试数据批量 `INSERT` SQL 生成器 |
| [docklet-ext-codegen](https://github.com/docklet-db/docklet-ext-codegen) | 可选功能扩展 | 表结构一键生成 Java (MyBatis-Plus / JPA)、TypeScript / Zod、Go、Rust、Python Pydantic 实体类 |

## 下载与发布

前往 [GitHub Releases](https://github.com/docklet-db/docklet-app/releases) 下载，或在应用内「设置 → 更新」手动检查并下载新版本。

推送 `v*` 标签（如 `git tag -a v0.3.5 -m "Release v0.3.5" && git push origin v0.3.5`）或在 GitHub Actions 手动触发 **Release** 工作流，即可自动构建并发布以下平台的安装包与 `SHA256SUMS.txt`：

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

刷新内置手动驱动与扩展目录（从各仓库 GitHub 最新 Release 读取 `driver.json` / `extension.json` 与 SHA-256）：

```sh
python3 scripts/update_registry.py
```

## License

[MIT](./LICENSE)
