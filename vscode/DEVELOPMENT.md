# 在 vscode 目录开发与发布

本 fork 的扩展 ID 是 `ganjinbo.oracle-java-terminal`。版本以本目录 `package.json` 的
`version` 为准。根目录 Ant 打包读取该版本。

## 环境与首次构建

Linux / WSL / macOS 使用 Bash 脚本 `dev.sh`。WSL 请在 VS Code 的 WSL 窗口打开本目录，
Java、Node、mise 和扩展宿主都应运行在 WSL 内。Windows 原生构建仍可使用根目录 Ant。

仓库 `mise.toml` 定义 Java 21、Ant、Maven、Node。新机器先自行检查并信任配置、安装工具：

```bash
cd /home/ganjb/project/javavscode-terminal/vscode
mise trust ../mise.toml
mise install
bash dev.sh bootstrap  # 仅全新、尚未应用补丁的 checkout 使用
```

`bootstrap` 初始化子模块、检查其工作区、应用补丁、构建 NetBeans 和语言服务器、编译扩展。
已经打过补丁的当前工作区直接使用 `prepare` 或 `build`，不要再次 bootstrap。
任务非交互启动时脚本会通过 `mise exec` 获取工具环境，也支持 `MISE_BIN` 指定 mise 路径。
未安装 mise 时使用已有 PATH/JAVA_HOME。

## 日常命令

所有命令均在本目录执行：

| 命令 | 用途 |
| --- | --- |
| `bash dev.sh prepare` | 编译 TypeScript；缺少语言服务器时初始化并构建，F5 自动调用 |
| `bash dev.sh watch` | 持续编译 TypeScript |
| `bash dev.sh server` | 更新 nbcode 服务及本地化资源 |
| `bash dev.sh netbeans` | 修改 netbeans Java 源码后重新构建上游平台和服务 |
| `bash dev.sh build` | 重建 nbcode 服务、资源及 TypeScript，不打包 |
| `bash dev.sh test` | 编译并执行单元测试，失败返回非零退出码 |
| `bash dev.sh smoke` | 下载隔离的 VS Code，验证真实服务启动、监控命令和卡死重启；需要图形环境 |
| `bash dev.sh debug ../../springbootboot` | 启动指定项目的 Extension Development Host，需要 PATH 中有 `code` |
| `bash dev.sh package` | 调用完整 Ant 打包流程，产物在 `../build/oracle-java-<version>.vsix` |
| `bash dev.sh publish ../build/oracle-java-0.2.0.vsix` | 使用 vsce 发布已经检查过的指定 VSIX |

`prepare` 仅在缺少依赖时安装依赖。有 lockfile 时用 `npm ci`；当前工作区原有
`package-lock.json` 删除状态不会因 prepare 恢复。更改依赖后应主动运行 `npm install`。
打包需要 lockfile 执行 `npm ci` 和生成第三方许可清单；缺失时 package 会生成它，
请审查并提交 lockfile，以保证发布依赖可复现。

修改版本可使用 `npm version patch --no-git-tag-version`。Ant 也保留
`-Dvsix.version=x.y.z` 的显式覆盖能力。发布前检查 publisher/name/version，安装 VSIX 验收，
配置自己的 Marketplace 发布凭据，再执行 publish；脚本不会在 build/package 后自动发布。
市场页使用本目录精简的 `README.md`，仅介绍 fork 的特殊改造；Ant 不再覆盖或删除这份文件。
不要将 PAT 写入仓库。发布依赖 package 步骤准备的 `../build/vsce` 工具。

## F5 与 mise JDK

在 VS Code 打开仓库根目录，选择 **Java Extension: Spring Boot** 后按 F5。Extension Development Host 会打开同级的 `springbootboot`。测试其他仓库时使用 **Java Extension: Empty Window**，然后在新窗口打开项目。修改 NetBeans 源码后执行 **Rebuild NetBeans and Java Extension** 任务。外层窗口用于 TypeScript 断点，内层窗口用于 Java 项目 Run/Debug。
如果同一窗口启用了上游 Oracle Java 插件，建议在测试 profile 禁用它，避免双语言服务器。

F5 的 preLaunchTask 只能给编译子进程设置环境，不能反向更新已运行的 VS Code 环境。
因此修复放在插件 JDK 发现中，而不是仅给 tasks.json 加 JAVA_HOME：

1. 显式 `jdk.jdkhome` 优先作为服务器 JDK。
2. 受信任工作区中，在项目目录调用 `mise where java`，验证 `bin/javac` 存在。
3. mise 无结果时使用继承的 `JDK_HOME`、`JAVA_HOME`，最后保留原启动器系统查找。

项目 JDK 优先使用显式 `jdk.project.jdkhome`，其次 mise；例如服务器需要 Java 21 而项目使用
Java 17，可显式设置服务器 JDK。当前插件只有一个服务级项目 JDK override，多根工作区
使用第一个根目录解析 mise；不同 JDK 的项目建议分别开窗口。
插件不会自动 trust 配置或下载 JDK。执行 `mise where java` 失败时，在测试项目终端检查
`mise trust` / `mise install`，然后使用监控面板的重启按钮。服务日志会记录选中的 mise JDK。

## Java Monitor 面板

底部与 Terminal/Output 同级新增 **Java Monitor**，使用 VS Code 原生 TreeView，支持主题、
键盘导航和用户拖动布局。标题栏依次提供重启、刷新、日志按钮；命令面板也可搜索
`Java: Restart Language Server`。视图不受 `nbJdkReady` 限制，启动失败时仍可操作。

布局为“Language server”和“Run / Debug processes”。每个进程展开显示 PID、父 PID、CPU、
常驻内存、运行时长/创建时间、监听端口、完整命令行。进程列表包括运行任务的 Maven/Gradle
中间进程及 Java 子进程，方便判断到底哪一层占用资源。

面板可见时每 3 秒采样一次，隐藏时停止定时采样；手动刷新始终可用。Linux/WSL CPU 使用
相邻采样的进程 CPU 时间差，单核 100%，多线程可超过 100%；第一帧等待下一次采样。
RSS 是常驻物理内存，不等于 JVM heap。Linux 根据 `/proc` socket inode 获取 TCP 监听与 UDP
绑定端口；Windows 使用 CIM 与 netstat，macOS 使用 ps 与 lsof（macOS CPU 为 OS 平均值，
端口仅 TCP）。权限不足或进程采样期间退出会明确显示不可用，不伪装成 0。

归属根据本扩展启动的语言服务器子进程树和 DAP process/runInTerminal 返回的本地 PID。
不会扫描并归入所有 Java 进程。Linux/Windows 使用进程创建标识避免 PID 复用误归属。
已采集的子进程被 reparent 后仍可继续显示；在面板隐藏期间启动又脱离父进程、且没有 DAP PID
的进程可能无法发现。远程 attach 的服务不在本机，无法提供其 OS 指标。

重启先禁止旧连接触发重复自动重启，停止客户端并终止本次服务器的进程组，3 秒后强制退出，
再初始化新客户端。重复点击会合并，旧的延迟重启不会杀掉新服务。初始化等待上限为 60 秒，
超时可通过日志检查。**重启会断开调试连接，也可能结束服务进程组内启动的应用/构建任务**，
随后需要重新 Run/Debug；不重载整个 VS Code，不删除缓存。

## 同步 Oracle 上游

在仓库根目录运行 `bash script/upstream-sync.sh status` 查看上游发布标签和当前构建输入。`bash script/upstream-sync.sh prepare vX.Y.Z /path/to/worktree` 会抓取指定标签，并在从 `custom` 创建的工作树合入。冲突保留在该工作树中。解决 manifest 冲突后基于合并结果重新生成并检查 npm lockfile。

先在独立工作树运行 `vscode/dev.sh bootstrap`。随后执行单元测试、运行冒烟和 VSIX 打包。Oracle 自带补丁之后应用 `patches/workspace-analysis.diff`，其中记录了服务端入口和项目筛选接入。自有 Gradle 刷新适配和 VS Code 界面分别位于 `nbcode/integration` 和 `vscode/src/analysis`。验证后把集成分支快进到 `custom`。发布时使用同一工作树生成的 VSIX，记录 Oracle 标签、两个子模块提交和 npm lockfile。

## 子模块 Git 提示

`.gitmodules` 对 netbeans 和 netbeans-l10n 设置 `ignore = dirty`，隐藏内部补丁和构建变动，
仍显示引用提交变化。本目录的 VS Code 设置关闭自动发现子模块；根目录现有本地 settings
也已同步配置。需要查看真实改动时执行 `git -C ../netbeans status`，或在根目录执行
`git status --ignore-submodules=none`。此设置不删除、还原或提交子模块内容。

## 验收

使用 `JAVA_ANALYSIS_SMOKE_PROJECT=/home/ganjb/project/springbootboot bash dev.sh smoke` 在隔离副本上检查工作区分析、Java 语义功能、切换分支、排除规则和重分析。`bash dev.sh smoke` 在空工作区验证启动和卡死重启。

`smoke` 启动的是独立 Linux Electron，不是 Windows 上已有的 VS Code。当前 Ubuntu/WSL
若提示缺少 `libnspr4.so`、`libnss3.so`、`libasound.so.2`，需提供 `libnspr4`、`libnss3`、
`libasound2t64` 运行库（发行版不同，ALSA 包名可能为 `libasound2`）。这不影响 Windows
VS Code 通过 WSL 的 F5 调试。本次验证通过临时解包库设置 `LD_LIBRARY_PATH`，没有安装系统包。

先执行 `bash dev.sh test` 和 `bash dev.sh build`。在 F5 窗口打开 Spring Boot 项目，分别
Run、Debug，核对面板 PID 与 `ps`、端口与 `ss -lntp`，停止应用确认条目消失；重复点击重启，
确认旧服务 PID 退出，新 PID 出现且补全恢复，再重新启动应用。发布前还应在原生 Windows / macOS
验收对应采集分支。无图形环境的命令行测试不能替代这些 UI 和调试协议验收。
