# 工作台 · dsh-workbench

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的整页个人工作台：把会话概览、番茄钟、便签、每日一言、主题皮肤、账户余额与快捷提示词集中在一个面板里，保持主聊天界面简洁。

> 社区插件，不是 DeepSeek 官方产品。

## 功能

- 从侧栏图标打开整页工作台，含会话与工作区概览及快捷操作。
- 番茄钟、便签、每日一言、快捷提示词等轻量工具。
- 可显示账户余额；数据来自同作者的本机余额插件路由。未安装相关插件时该区域不可用。
- 可切换主题皮肤；需同时安装 `dsh-theme-pack` 才能获得完整皮肤服务，未安装时自动降级。
- 便签、提示词等个人内容保存在浏览器本地存储，不需要账号；除余额查询外不发起额外网络请求。

## 安装

```text
plugin_manager install_bundle github:camik86/dsh-workbench
```

或：

```bash
dsh plugin --profile desktop add github:camik86/dsh-workbench
```

可选搭配：

```text
plugin_manager install_bundle github:camik86/dsh-theme-pack
plugin_manager install_bundle github:camik86/dsh-minimal-balance
```

包名保持为 `@local/dsh-workbench`，与桌面 profile 的本地链接安装一致；GitHub 安装使用仓库地址即可。

## 兼容性

面向 DSH Desktop/Web 0.3.0-rc.4 的客户端槽位与服务；升级后可能需要同步修改。工作台里的便签和提示词属于浏览器本地数据，清理站点数据前请自行备份。

## 许可

[MIT](LICENSE)
