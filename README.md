# 阿里云 CDT 流量监控 & 自动止损脚本 (支持国内/国际双版本)

![OS](https://img.shields.io/badge/OS-Linux-blue?logo=linux)
![Python](https://img.shields.io/badge/Python-3.x-yellow?logo=python)
![Alibaba Cloud](https://img.shields.io/badge/Alibaba%20Cloud-Domestic%20%26%20International-orange?logo=alibabacloud)

一个不仅为自定义 **Alpine** 系统准备的，更全面支持 **阿里云国内版（人民币结算）** 与 **阿里云国际版（美元结算）** 的 **CDT 公网流量监控 + 自动止损工具**。  
在公网流量超过配置阈值后提交 ECS 停止请求；账单与余额用于监控和预警。全面适配多节点区域及 Python 3.12 兼容性问题。

---

## 📺 视频教程

<div align="center">
  <a href="https://www.bilibili.com/video/BV1b2rfBnEZg/" target="_blank">
    <img width="650" src="https://images.weserv.nl/?url=i2.hdslb.com/bfs/archive/49eb886eab33d88e1cc88c2d3bd624d7eb703d32.jpg" alt="点击观看演示视频" />
  </a>
  <br><br>
  <a href="https://www.bilibili.com/video/BV1b2rfBnEZg/" target="_blank">
    <img src="https://img.shields.io/badge/Bilibili-点击上方封面或此处观看完整视频-FF8EB3?style=for-the-badge&logo=bilibili&logoColor=white" alt="Bilibili Video Tutorial"/>
  </a>
  <br>
  <p><b>📺 超详尽保姆级从零操作演示与避坑防潮指南！</b></p>
</div>

---

## ✨ 核心特性

- 🌍 **双轨支持**：完美支持中国内地账单系统（￥）与国际账单系统（$）。
- 🛡️ **流量熔断**：默认每 5 分钟检测 CDT 使用量；超过阈值后提交 ECS 停止请求（实际检测间隔受 cron 调度与 API 响应影响）。
- 💵 **底层双端兼容**：绕过 API 限制，动态适配业务节点读取当月实时账单余额。
- 🚀 **防黑洞卡死机制**：内置 SNI 与 IPv6 黑洞自动绕过补丁，保障常驻任务在高延迟或 Python 3.12+ 环境下稳定运行。
- 🔄 **自动恢复**：次月流量重置后自动开机恢复业务。
- 📊 **多账号多地域**：同时监控任意组合（不同账号、不同区域、不同内外版实例）。
- 📩 **Telegram 通知**：异常监控告警 + 每日图文并茂的汇总日报。
- 💳 **余额显示**：每日日报、监控告警与机器人状态查询同步展示账户可用余额，欠费风险一目了然。
- 🤖 **可选 Telegram 控制机器人**：通过管理员白名单远程查询状态、开机、关机、重启和设置定时开关机。

---

## ⭐ 运行截图

<div align="center">
  <img src="https://github.com/user-attachments/assets/381e346d-604b-47c7-9970-e4e29c87bfb0" width="320" alt="运行截图" />
  <br>
  <p><i>运行效果预览</i></p>
</div>

---

## 🛠️ 前置准备

### 1️⃣ Telegram 通知参数
- 创建机器人并获取 Token：[@BotFather](https://t.me/BotFather)
- 获取您接收消息的 Chat ID：[@userinfobot](https://t.me/userinfobot)
- 如需启用控制机器人，还需要获取允许操作 ECS 的 Telegram 用户 ID。注意：用户 ID 不等于群组 Chat ID。

### 2️⃣ 阿里云 RAM 权限设置
为了安全起见，**强烈建议不要使用主账号**。请前往阿里云 RAM 访问控制台创建子用户并授予系统权限：
- 🇨🇳 **国内版 RAM 权限设置入口**：👉 [点击进入阿里云国内站 RAM 控制台](https://ram.console.aliyun.com/users)
- 🌐 **国际版 RAM 权限设置入口**：👉 [打开阿里云国际站 RAM 控制台](https://ram.console.alibabacloud.com/users)

需要授予的安全权限：
- `AliyunECSFullAccess`（含开关机与查询权限）
- `AliyunCDTReadOnlyAccess` 或 `AliyunCDTFullAccess`（查询流量）
- `AliyunBSSReadOnlyAccess`（查询财务、账单与账户余额模块）

*(若需要了解详细的创建与使用流程，请查阅本项目内的 [实例开通指南](实例开通.md))*

---

## （一） Alpine Linux（VNC）初始化（可选，针对底层系统玩家）

> ⚠️ **如果您是普通的 Linux (如 Ubuntu/Debian) 用户，请直接跳过本节至 "(三) 一键安装"，本节仅适用于脱水版 Alpine 系统。**

1. 先在本地电脑登录有仓库访问权限的 GitHub 账号，克隆本私有仓库：
   ```powershell
   git clone https://github.com/Mr-huzhifei/Huzf-aliyun.git
   ```
2. 打开本地克隆目录中的 [`vnc.sh`](https://github.com/Mr-huzhifei/Huzf-aliyun/blob/main/vnc.sh)，复制全文。
3. 登录阿里云实例的 **VNC 控制台**，将代码完整粘贴并回车执行。
4. 初始完毕后即可按以下默认信息 SSH 远程登录：
   - **用户名**：`root`
   - **初始化密码**：`huzhihui2001`

## （二） Alpine 修复 GRUB 引导并重装 Debian 13 (可选扩展)

> 适用于 **系统无法启动 / GRUB 损坏 / Debian 无法进入** 等进阶场景。通过 **Alpine Linux + chroot** 的方式修复引导并重装 Debian 13。

使用 **root 用户** 登录 Alpine。私有仓库不能匿名 wget；先在有仓库权限的电脑上克隆，再将脚本传到服务器：

```powershell
git clone https://github.com/Mr-huzhifei/Huzf-aliyun.git
scp .\\Huzf-aliyun\\install2.sh root@<服务器地址>:/root/install2.sh
```

在 Alpine 的 SSH/VNC 终端运行：

```sh
sh /root/install2.sh
```

> `install2.sh` 按 POSIX sh 编写并从 `/dev/tty` 读取交互输入。此步骤会重装系统；运行前备份数据并确认目标磁盘。

---

## （三） 一键安装与配置监控 (所有适用者推荐)

使用 **root 用户** 在 Debian/Ubuntu 或 RHEL 系服务器执行。私有仓库需要先用有访问权限的 GitHub 账号克隆到服务器（或从已授权电脑安全传输）：

```bash
git clone https://github.com/Mr-huzhifei/Huzf-aliyun.git
cd Huzf-aliyun
bash ./install.sh
```

> 若服务器未配置 GitHub 私有仓库认证，请先按 GitHub 官方文档设置 SSH key 或 fine-grained token；不要把 token 写进命令历史或公开日志。Alpine 用户请先按前两步完成 Debian 重装。

脚本将提供交互式配置，自动：
* 检测并修齐 Python 运行微环境与 Pip 依赖。
* 从私有仓库本地目录复制监控、日报与 Bot 执行脚本。
* 引导您录入 Telegram 配置、选择站别类型（人民币或美元账单）、输入并配置多个待监控账号。
* 可选启用 Telegram 控制机器人，并配置允许远程操作 ECS 的管理员用户 ID。
* 设置系统计划任务（Cron），按 **5分钟/次** 及每天早 9 点执行巡检与汇报。

> 提示：如果日后需要增加、删除机器或刷新底层组件配置，只需再次运行该脚本命令即可进入智能管理面板。

> 提示：国内站（CNY 结算）账号的扣费预警阈值默认按 1 USD ≈ 7.0 CNY 折算，如需自定义汇率，可在 `config.json` 对应实例配置中添加 `"usd_cny_rate": 7.2` 字段。

### ☁️ Cloudflare Worker 无服务器监控（独立版本）

`cloudflare/` 是独立的 Cloudflare Workers 版本，不替换服务器上的 Python 监控、日报或 Bot。它使用每分钟 Cron 调度：每日定时操作每分钟检查，流量监控每 5 分钟执行；Durable Object 保存巡检和定时状态。Telegram 支持 `/list`、`/status <实例名或ID>` 查看实时状态、规格、IP 和 CDT 本月用量（该 AccessKey 汇总），以及 `/start_instance`、确认式 `/stop`、`/reboot`、`/timers` 和每日定时开关机。当前 Worker 已对配置实例启用自动超限关机和低流量自动开机，阈值为 180 GB；这是账号级 CDT 汇总流量阈值，可能包含 EIP/CBWP 产品用量，不是纯 ECS 单实例统计。

```bash
cd cloudflare
npm install
npm test
npx wrangler login
npx wrangler deploy
```

部署前请阅读 [`cloudflare/README.md`](cloudflare/README.md)。手动 ECS 控制需要账号级 `enableControlActions=true`、全局 `ENABLE_ECS_ACTIONS=true` 和相应 ECS 写权限；每次操作要在 Telegram 点击确认。当前 Cloudflare 实例已开启 180 GB CDT 账号汇总阈值自动关机及低流量自动开机；CDT 汇总可能包含 EIP/CBWP 用量，并非单 ECS 实例专属流量。若不接受此流量口径，请关闭账号 Secret 中的 `enableActions` 和 `enableStartActions`。Python 服务器版本的配置和运行方式不受影响。

---

## 🤖 Telegram 控制机器人（可选）

安装脚本默认不会启用控制机器人。只有在首次安装或管理菜单中明确选择启用后，才会创建 `aliyun-ecs-bot.service`。

启用后支持以下命令：

```text
/menu                     打开交互菜单
/list                     查看实例列表
/status <实例名或ID>       查询实例状态
/start_instance <实例名或ID> 开机
/stop <实例名或ID>         关机，需确认
/reboot <实例名或ID>       重启，需确认
/timers                   查看定时任务
/help                     查看帮助
```

管理服务：

```bash
systemctl status aliyun-ecs-bot.service
systemctl restart aliyun-ecs-bot.service
systemctl stop aliyun-ecs-bot.service
```

也可以重新运行安装脚本进入管理菜单，选择 **Telegram 控制机器人管理**，进行启用、停用、查看状态或修改管理员 ID。

> 注意：控制机器人具备远程开机、关机、重启 ECS 的能力。请务必使用 RAM 子账号和最小必要权限，并只把可信 Telegram 用户 ID 写入 `admin_users`。

---

## ⏸️ 暂停/恢复某台机器的监控

当某台机器处于特殊状态（例如安全锁定、维护或暂不希望自动开机/关机）时，可以临时暂停监控：

1. 重新运行安装脚本进入管理面板。
2. 选择 **“暂停/恢复监控实例 (Pause/Resume)”**。
3. 选择目标机器（如 `HK-02`）即可切换暂停/恢复状态。

暂停后：
- `monitor.py` 将跳过该机器的巡检与自动开关机。
- `report.py` 会在日报里标注“监控已暂停”。

---

## 🗑️ 卸载

```bash
cd /path/to/Huzf-aliyun
sudo bash ./uninstall.sh
```

---

## ⚠️ 免责声明

1. 本项目仅供学习与技术交流使用。
2. 虽然我们尽力适配和兜底了绝大部分的系统、网络、API 阻断与连接层 BUG，但**作者不对因脚本异常、API 变更、依赖挂除或配置错误导致的任何流量流失及费用直接负责。**
3. **强烈建议同时在阿里云费用中心后台设置「预算告警 / 垫底限额」作为最后的防线。**

---

## 🙏 致谢

感谢 [@alatter](https://github.com/alatter) 在原项目 [PR #6](https://github.com/10000ge10000/aliyun_monitor/pull/6) 中提供 Telegram ECS 控制机器人思路与原型，实现方向包括实例状态查询、远程开关机/重启、定时任务和机器人交互菜单。本项目已在当前 `src/` 结构中选择性吸收并完善相关能力。

---

## ⭐ 欢迎 Star 支持

如果这个项目帮您梳理了多节点的部署或者成功避免了一次“破产”，欢迎点个 ⭐！你的支持是我们持续维护的动力 🙏
