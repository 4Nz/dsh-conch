---
name: remote-tunnel-ngrok
description: 当跨设备直连不可达且用户明确选择通过 ngrok 建立临时穿透通道时使用。负责在工作机（被访问端）检查海螺远程设备端口（默认 37422，严禁指向 37421）、检测 ngrok CLI 与配置、启停本脚本拉起的 ngrok 实例并返回公网 HTTPS 地址；不负责设备配对或长期常驻托管。
---

# T9 跨设备临时穿透辅助（ngrok）

本 Skill 与海螺插件核心完全解耦，仅在「连通性探测直连不可达」且「用户明确选择 ngrok 临时通道」时使用。

## 选型与安全边界

- **长期 / 高频跨设备**：优先建议局域网直连或私有组网（Tailscale / ZeroTier / WireGuard），零公网暴露。
- **临时外出 / 应急**：使用本 Skill 拉起 ngrok，并务必配合海螺「设置 → 设备连接 → 远程访问总闸」的自动关闭 TTL（默认 8 小时）。
- **严禁指向 37421**：只能转发海螺独立远程设备端口（默认 `127.0.0.1:37422`），绝不能转发本机 `37421` 通知/通道端口。
- **总闸与 Tunnel 独立**：海螺关闭总闸会立即停掉 `37422` 端口（公网立刻失效），但不会自动终止本 Skill 拉起的 ngrok 进程；不用时请用 `helper.mjs stop` 停止。

## 命令用法

```bash
# 1. 检测 ngrok CLI、Authtoken 及海螺 37422 端口就绪状态
node "<本 Skill 目录>/helper.mjs" check --port 37422

# 2. 启动独立 ngrok 实例（可选 --domain <静态域名>，自动避开 4040 本地 API 冲突）
node "<本 Skill 目录>/helper.mjs" start --port 37422
node "<本 Skill 目录>/helper.mjs" start --port 37422 --domain your-static.ngrok-free.app

# 3. 查看本脚本管理的实例状态与最新公网 HTTPS 地址
node "<本 Skill 目录>/helper.mjs" status

# 4. 仅停止本脚本启动的 ngrok 实例（绝不 killall 其他 ngrok 进程）
node "<本 Skill 目录>/helper.mjs" stop
```

拿到 `public_url` 后，回到主控端 A 的「设置 → 设备连接」或通过 `relay_remote_probe` 复测并完成配对/改地址（免费版重启后 URL 会变化，用「编辑地址」走双向验签无缝续接）。
