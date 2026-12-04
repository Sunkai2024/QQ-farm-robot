# QQ 农场与牧场脚本

Node.js 运行的农场、好友巡查与牧场自动化脚本，基于 [Xx1aoy1/qq-farm](https://github.com/Xx1aoy1/qq-farm) 修改和扩展。此目录是去敏发布草稿，上游基础代码的再分发授权尚待确认，详见 [来源与许可证](THIRD_PARTY_NOTICES.md)。未包含账号、登录链接、好友名单、真实抓包、日志或客户端 WASM。

## 项目来源与致谢

本项目的大量基础代码来自 **[Xx1aoy1/qq-farm](https://github.com/Xx1aoy1/qq-farm)**，最初部署使用提交 [`b131b399052ba012b50956e23bb870bb1161dfc9`](https://github.com/Xx1aoy1/qq-farm/commit/b131b399052ba012b50956e23bb870bb1161dfc9)，核心文件为 [`src/qqfarm.js`](https://github.com/Xx1aoy1/qq-farm/blob/b131b399052ba012b50956e23bb870bb1161dfc9/src/qqfarm.js)。感谢原项目作者与贡献者的工作。

沿用和参考的基础包括登录与网关通信、WebSocket 客户端、protobuf 编解码与协议结构、WASM 加密调用方式、作物表以及农场、好友、任务和通知等基础逻辑。本项目是在这些基础上继续修改和扩展，后续工作主要包括：好友状态批量查询与成熟优先巡查、种子背包优先处理、按堆栈 UID 出售并核对服务端确认、断线退出处理、牧场集成，以及去敏、测试和部署整理。

牧场协议与行为另参考了 **[DeaAnchora/qq-farm-lsposed](https://github.com/DeaAnchora/qq-farm-lsposed)**，来源与 GPL-3.0 许可说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。本项目不属于上述仓库的官方发布，也不代表腾讯官方。上述来源说明不替代原作者的许可；本包不对上游代码授予新的再分发权限。

## 功能

- 农场：收获、补种、自家浇水除草除虫、任务与背包农产品出售。
- 好友：每 10 分钟查询全部已配置好友的状态，优先访问可偷或已成熟的农场；每轮最多 30 人并轮换候选。不为好友浇水、除草或除虫。
- 牧场：切换场景、收取动物及产物、清理、投喂、补充饲料、领取任务，结束后切回农场。
- 牧场空位优先购买已解锁且类型兼容的最高等级幼崽；购买预算、余额与回包确认约束仍然生效。
- 农场和牧场出售保留每个堆栈的 UID，以服务端确认的出售数量、金币或牧场币记录收益；种子、幼崽及不符合条件的物品不会混卖。

本脚本不会自动发现完整 QQ 好友名单，必须自行提供好友 GID。会话凭据可能过期；守护进程不能生成新的有效凭据。协议变化也可能导致功能失效。请仅对自己有权使用的账号操作，并遵守游戏服务规则。

## 本地运行

需要 Node.js 18 或更新版本。默认使用内置 WebSocket 与 protobuf 实现，离线测试不需要安装第三方依赖。也支持运行环境中已安装的 `ws` 模块。

```bash
cp .env.example .env
chmod 600 .env
npm run check
npm test
npm run selftest
```

编辑 `.env`：填入自己当前有效的完整 `QQFARM_URL`，并把合法取得、接口兼容的 `tsdk.wasm` 放到 `runtime/tsdk.wasm`，或通过 `QQFARM_WASM_FILE` 指定路径。该二进制未确认再分发许可，因此不包含在此发布包，也不提供自动下载。缺少文件时启动会明确报错，不会登录游戏。

```bash
npm run selftest:crypto
npm start
```

`selftest` 只检查协议和土地逻辑，明确跳过 WASM；`selftest:crypto` 还检查本地二进制加密往返，均不连接游戏。通过离线测试不代表当前网关登录已验证。这个发布副本没有使用真实账号测试登录。

## 配置

配置读取顺序是：现有进程环境优先，其次选中的配置文件。文件按 `QQFARM_ENV_FILE`、`/ql/data/qqfarm/env`、源码目录 `.env` 的顺序选取首个存在的文件。设置 `QQFARM_NO_ENV_FILE=1` 可禁用文件读取。配置文件采用简单 `KEY=VALUE`，不执行 shell、不展开变量。修改后重启进程。

| 变量 | 示例或行为 |
| --- | --- |
| `QQFARM_URL` | 完整登录 URL；保密，不要贴到 issue 或提交记录 |
| `QQFARM_WASM_FILE` | 本地兼容 WASM 路径；未设置时查找 `runtime/tsdk.wasm` 和本地 `tsdk.wasm` |
| `QQFARM_MODE` | `once` 单次，`loop` 持续运行；示例设置为 `loop` |
| `QQFARM_STATE_DIR` | 私有状态目录；不设置时使用源码下 `state/` |
| `QQFARM_FARM_TICK` / `QQFARM_RANCH_TICK` | 自家农场和牧场间隔，单位秒 |
| `QQFARM_FRIEND_TICK` / `QQFARM_FRIEND_MAX` | 默认 `600` 秒，每轮最多 `30` 人 |
| `QQFARM_FRIEND_GIDS` | 自行填入的好友 GID，用英文逗号分隔；发布包为空 |
| `QQFARM_STRATEGY` | `bag` 优先背包种子；也支持 `level`、`exp`、`preferred` |
| `QQFARM_SEED_BUY` | `1` 允许按策略购买种子；`0` 禁止购买 |
| `QQFARM_FERTILIZER` | `none`、`normal`、`organic`、`both`；示例为 `none` |
| `QQFARM_SELL` / `QQFARM_RANCH_SELL` | 分别控制农场与牧场自动出售 |
| `QQFARM_RANCH` / `QQFARM_RANCH_PLACE` / `QQFARM_RANCH_BUY` | 控制牧场巡查、补位和幼崽购买 |
| `QQFARM_NOTIFY` | 示例关闭通知；启用后还需配置自己的推送服务 |

农场 `bag` 策略先用背包内已识别种子；静态作物表可能落后于游戏。目前兼容额外种子 ID `20307`，不会盲种所有未知物品。牧场开启购买时，最高等级幼崽优先于背包中的低等级幼崽，会消耗游戏金币。关闭 `QQFARM_RANCH_BUY` 可只用背包幼崽。更多配置及默认值见 `qqfarm.js` 中的 `CFG`。

好友也可存到私有状态目录的 `friend-gids-<自己的GID>.json`，内容为数字数组；兼容 `friend-gids.json`。账号专属文件优先，空数组代表不访问好友。示例不附带任何真实名单。

## Linux 后台运行

提供用户级 systemd 模板，假定项目位于 `~/qqfarm` 且 Node 位于 `/usr/bin/node`，不符合时修改模板。每个账号使用独立实例、配置文件和状态目录；`loop` 模式下不要把多个账号放进同一进程，因为第一个账号持续运行时后续账号不会开始。

```bash
mkdir -p ~/.config/qqfarm ~/.config/systemd/user
cp .env.example ~/.config/qqfarm/main.env
chmod 600 ~/.config/qqfarm/main.env
cp deploy/qqfarm@.service ~/.config/systemd/user/
```

编辑 `main.env`，将 WASM 路径设为绝对路径。systemd 模板强制持续运行、关闭隐式 `.env` 读取并按实例隔离状态目录。

```bash
systemctl --user daemon-reload
systemctl --user enable --now qqfarm@main
systemctl --user status qqfarm@main
journalctl --user -u qqfarm@main -n 50
```

如果需要退出 SSH 后继续运行，按服务器政策为自己的用户启用 linger。服务会重启可恢复的异常；退出码 `1`（启动问题）或 `43`（所有凭据失效）停止自动重启。补齐依赖或更新凭据后执行 `systemctl --user reset-failed qqfarm@main` 与 `systemctl --user restart qqfarm@main`。

## 发布前

1. 确认 `Xx1aoy1/qq-farm` 基础代码的再分发授权及兼容的分发条款，保留原作者署名及牧场参考项目的 GPL 许可。
2. 运行 `npm run check`、`npm test`、`npm run selftest`，阅读扫描结果。
3. 只上传本去敏目录中的源码与示例，检查 `git status --short`、`git diff --cached`；不要使用 `git add -f` 添加被忽略的数据。

不要把运行目录、`.env`、真实 HAR/BIN、账号状态或完整日志混进仓库。自动扫描有覆盖范围限制，新增文件需要人工复核。凭据及日志处理见 [SECURITY.md](SECURITY.md)。实验性扫码、原始响应诊断和第三方二维码图床调用已从发布副本移除。
