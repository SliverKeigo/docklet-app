# Docklet

跨平台桌面数据库客户端，支持 Oracle、PostgreSQL、MySQL / MariaDB 与 SQLite。

前端基于 [NSH](https://nsh.dev)（TSX + Tailwind），原生桥接层基于 Rust（`ext/docklet-native`），各数据库驱动以独立进程方式运行并通过 [docklet-driver-api](https://github.com/SliverKeigo/docklet-driver-api) 协议通信。

## 核心功能

- **多数据库独立驱动**：支持 Oracle、PostgreSQL、MySQL / MariaDB、SQLite。驱动在「设置 → 驱动」中按需手动安装与升级，不自动静默下载或更新，版本由用户自主掌控。
- **环境标签与防误操作**：支持为连接标记「开发 / 测试 / 预发 / 生产」环境与「只读保护」；生产环境以醒目视觉区分且每次写入强制二次确认，只读连接拦截所有写入、导入与 DDL 操作。
- **SSH 隧道与 TLS/SSL 加密**：内置跨平台 OpenSSH 端口转发（私钥 / 密码认证）与 TLS/SSL 连接选项；保存的数据库与 SSH 密码使用 AES-256-GCM 加密存于本机跨平台 `docklet.db` + `docklet.key` 中（不依赖单平台系统钥匙串）。
- **SQL 编辑器与效率工具**：语法高亮、表/列/函数自动补全、格式化、多语句脚本执行、**执行计划（EXPLAIN / EXPLAIN ANALYZE）**、**SQL 常用片段（Snippets）** 与查询历史。
- **表数据与结构管理**：分页浏览、条件筛选与快捷 `WHERE`、单元格行级增删改与手动/自动事务提交回滚、**新建表向导**、多方言列/索引/约束/外键/触发器/DDL 查看与编辑、CSV/Excel 批量导入与 SQL/CSV/Excel 流式导出。

## 关联仓库

| 仓库 | 说明 |
| --- | --- |
| [docklet-driver-api](https://github.com/SliverKeigo/docklet-driver-api) | 驱动 IPC 协议与共享类型定义 |
| [docklet-ext-oracle](https://github.com/SliverKeigo/docklet-ext-oracle) | Oracle 驱动（Go + godror / Instant Client） |
| [docklet-ext-postgres](https://github.com/SliverKeigo/docklet-ext-postgres) | PostgreSQL 驱动（纯 Rust） |
| [docklet-ext-mysql](https://github.com/SliverKeigo/docklet-ext-mysql) | MySQL / MariaDB 驱动（纯 Rust） |
| [docklet-ext-sqlite](https://github.com/SliverKeigo/docklet-ext-sqlite) | SQLite 驱动（纯 Rust，内置 SQLite） |

## 下载与发布

推送 `v*` 标签（如 `git tag v0.1.0 && git push --tags`）或在 GitHub Actions 手动触发 **Release** 工作流，即可自动构建并发布以下平台的安装包：

- **macOS Apple Silicon (`arm64`)**：`.dmg` / `.zip`
- **macOS Intel (`x86_64`)**：`.dmg` / `.zip`
- **Windows (`x64`)**：`.zip`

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
