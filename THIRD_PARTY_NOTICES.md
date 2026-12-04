# 来源与许可证

这是去敏后的本地发布草稿。基础农场源码的来源已确认，再分发授权仍待确认。免费提供不等于拥有再许可权。

| 部分 | 来源 | 状态 |
| --- | --- | --- |
| `qqfarm.js` 基础农场实现与静态协议、作物表 | [Xx1aoy1/qq-farm](https://github.com/Xx1aoy1/qq-farm)，`src/qqfarm.js` | 来源已确认；所用提交未见明确许可证，再分发授权待确认 |
| `ranch.js` 牧场协议与行为参考 | [DeaAnchora/qq-farm-lsposed](https://github.com/DeaAnchora/qq-farm-lsposed) | 上游 GPL-3.0；保留来源及许可文本 |
| `tsdk.wasm` 客户端运行依赖 | 游戏客户端 | 不随发布包分发，需自行依法准备兼容文件 |
| `test/fixtures.js` | 根据协议结构构造的虚构测试数据 | 不含真实抓包、账号、昵称、好友或余额 |

## 农场基础来源

原项目：[Xx1aoy1/qq-farm](https://github.com/Xx1aoy1/qq-farm)，作者账号标识为 Xx1aoy1。最初采用的固定提交为 [`b131b399052ba012b50956e23bb870bb1161dfc9`](https://github.com/Xx1aoy1/qq-farm/commit/b131b399052ba012b50956e23bb870bb1161dfc9)，基础文件为 [`src/qqfarm.js`](https://github.com/Xx1aoy1/qq-farm/blob/b131b399052ba012b50956e23bb870bb1161dfc9/src/qqfarm.js)。

本项目大量基础实现沿用或参考该文件，包括网关连接与登录、WebSocket 客户端、protobuf 编解码、游戏协议结构、WASM 加密调用、静态作物表，以及农场、好友、任务和通知等逻辑。后续在此基础上修改了好友成熟优先巡查、种子处理、出售确认及断线恢复，并增加牧场集成、去敏、虚构测试数据与部署文档。感谢原作者和贡献者；保留上述代码时也应保留此来源说明。

核对所用提交的完整文件树及 README 后，未发现 LICENSE、COPYING 或明确的开源许可声明；GitHub 仓库元数据的 license 字段也为空。仓库可公开访问不等于已授予任意再分发或再许可权限。当前仅记录已确认的来源，不将基础代码擅自标记为 MIT 或 GPL，也不通过本包授予尚未确认的权利。

## 牧场参考来源

牧场参考固定版本：`b828295d456a4e4daae289aca235d48e8492f306`，文件 `app/src/main/assets/qqfarm_bot.js`。上游项目作者标识为 DeaAnchora。本项目的 Node.js 牧场实现包含场景切换、按等级选择幼崽、背包堆栈出售和状态验证等适配，不是 Android 模块的安装包。

上游 GPL 原文见 [LICENSES/GPL-3.0.txt](LICENSES/GPL-3.0.txt)。未打包上游 APK、注入脚本、腾讯分析脚本或客户端二进制。QQ 与相关游戏名称、服务和素材属于其相应权利人；本项目不代表官方。
