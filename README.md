# 夜航 · Night Radio

[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](https://www.gnu.org/licenses/agpl-3.0.html)  ![Made by Wang Nan](https://img.shields.io/badge/Made%20by-Wang%20Nan-brightgreen)  ![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-orange)  ![JavaScript](https://img.shields.io/badge/JavaScript-ES%20Modules-yellow)

夜航是通过 Gate 密码进入的聊天站，提供公共频道和邀请制私聊。使用 WebSocket 实时通知在线访客，并将所有频道的消息归档到 GitHub 私有数据仓库。Worker 负责房间权限、收发消息和归档，页面支持桌面侧栏及手机顶部的「房间」菜单。

## 使用方式

1. 打开夜航的站点地址并通过 Gate 验密，即可进入公共频道。
2. 选择「创建私聊」，填写房名与人数上限。默认两人，房主占一个名额。创建后在房间设置里生成并复制邀请口令。
3. 受邀人先通过夜航的站点验密，再选择「加入房间」输入口令。成功后，每位成员都能在自己的列表里打开该私聊。
4. 房主可调整人数上限、关闭邀请或换发口令。上限至少为两人且不得低于当前成员数。满员时，本轮邀请在最后一个名额被占用的同一事务中失效。邀请口令生成后可立即复制，服务端仅保存摘要。

| 房间操作 | 权限与效果 |
|---|---|
| 退出房间 | 普通成员确认后退出，自己的列表移除房间，释放一个成员席位，同时撤销对此房间的读写和实时连接权限。已失效的旧口令仍保持失效。 |
| 关闭房间 | 房主确认后停止发言和邀请。房主和成员保留房间及历史查看权限。 |
| 重新启用 | 房主可恢复已关闭房间的发言。如需邀请新成员，再生成一轮邀请。 |
| 删除房间 | 房主确认后撤销房间访问，从成员列表移除房间。已归档消息留在 GitHub，待归档消息写入确认后再清理本地消息。删除标记保留，旧请求无法恢复该房间。 |

匿名身份由浏览器在本站的本地存储维护。同一个浏览器配置文件重新验密时继续沿用该身份。换设备、浏览器或清除站点数据会产生新身份，普通成员需要重新受邀。房主同样依赖原身份管理房间。平台的私有仓库协作者可以读取归档，其中包括私聊。

## 运行原理

### 一个 Worker，每房一个 Durable Object

`Room` 为每个房间独立保存成员、房主、容量、邀请状态、消息队列和归档索引。公共频道沿用 `main`，私聊按房间 UUID 分配独立的 `Room` 实例。 `RoomDirectory` 以匿名成员的摘要为索引维护该成员的房间列表。同一 Night Radio Worker 部署这两个 SQLite Durable Object 类。加入、退出和房间权限由对应房间决定，列表同步可以重试。

### 实时通信和权限

站点地址指向 Gate。验密后，Gate 经 Service Binding 请求 `chat.html`，注入页内授权，再自动加载 `radio.js`。新消息先保存到房间的 SQLite，随后通过休眠型 WebSocket 发出 `changed`，浏览器据此向 HTTP API 拉取消息。常态下消息即时同步，连接健康但约 60 秒未同步时补拉。断线期间仅在前台每 5 秒补拉，并按 2–30 秒退避重连。 [Cloudflare WebSocket Hibernation](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)

Gate 负责校验站点 grant。私聊的历史读取、发言、实时连接均再经 `Room` 做成员校验，房间管理操作另检查房主权限。WebSocket 连接票据只可用一次，有效期 20 秒。私聊票据同时绑定房间 UUID 与匿名身份摘要。每个页面授权对应当前查看的一个实时房间，切换房间、锁定页面或失去成员权限时结束相关连接。

### 消息归档、热缓存和分页

| 阶段 | 数据如何处理 |
|---|---|
| 写入 | 消息按房间分配递增 ID，先持久写入该房间的 SQLite 待归档队列。客户端操作 ID `nonce` 用于重复提交去重。每条新消息最多 2000 个 UTF-16 代码单元，同一匿名成员在同一房间最多每秒发送一条。 |
| 归档 | 待归档达到 40 条，或首条待归档消息等待约 60 秒后，触发归档。每个分片最多 40 条。写入失败时保留同批记录并退避重试，确认 GitHub 已保存该批后再推进归档索引。 |
| 缓存 | 每房最多保留最近 120 条已归档消息作为热缓存，过期上限为 24 小时。已确认归档的本地副本可清理，未确认归档的消息继续保存在 SQLite。房间状态、消息编号和分片索引继续保留。 |
| 回读 | 初次加载最多取最新 60 条，也可向前分页。优先读取本地消息，命中缺页时按索引获取所需的 GitHub 分片并短时缓存。单次请求最多回读 4 个分片，达到边界时可继续分页。 |

GitHub 私有仓库保存已归档的长期消息。历史回读前以及归档时，Worker 会核对仓库仍为 Private。GitHub 暂不可用时可继续提供手头的历史数据，缺失部分会提示重试，待归档消息等恢复后补写。SQLite 中的暂存队列、房主、成员、房间状态和列表仍由 Cloudflare Durable Objects 管理。

## 配置与接入

### 私有 GitHub 数据仓库

| 配置 | 示例或要求 |
|---|---|
| `GITHUB_REPO` | `owner/NightRadio-messages`，填写拥有者和仓库名，仓库保持 Private。 |
| `GITHUB_BRANCH` | `main` 或实际数据分支，先创建该分支并允许令牌直接提交。 |
| `GITHUB_TOKEN` | 在 Worker 的 Secrets 中设置。创建 fine-grained PAT，仅授权该数据仓库，权限为 Contents **Read and write** 与 Metadata Read。 |

数据仓库根目录采用以下布局。

```text
night-radio/
├── public/
│   ├── part-00000001.json
│   └── part-00000002.json
└── rooms/
    └── <房间 UUID>/
        └── part-00000001.json
```

每个文件是 UTF-8 JSON 数组，每条记录包含 `id`、`author`、`time`、`content`、`nonce`。消息编号在各房间内分别从 1 递增，分片编号也按目录从 1 递增。仓库中的数据分片由 Worker 通过 Contents API 读取和追加。 [GitHub Contents API](https://docs.github.com/en/rest/repos/contents)

### Gate 与 HTML 契约

Night Radio 的 `wrangler.toml` 默认 `name = "night-radio"`，对应 Gate 的 `[[services]].service`。Gate 的 `[[services]].binding` 与 `[vars.GATE_TARGETS.radio].binding` 同为 `RADIO_CONTENT`。目标站点的域名由 Gate 接收，内容 Worker 保持 `workers_dev = false`、`preview_urls = false`，也不添加公网路由。

| Gate 域名上的路径 | 绑定内路径 | 作用 |
|---|---|---|
| GET `/`，完成验密后 | GET `/private/page` | 返回聊天 HTML，Gate 在此建立页面授权。 |
| GET `/_app/radio.js` | GET `/private/radio.js` | Gate 的 `module_path` 所指定的 ES 模块，登记为 `script` 资源，当前上限 64 KiB。 |
| GET/POST `/_app/messages` | GET/POST `/private/messages` | 公共历史、分页、发言、房间和邀请管理，登记为 `json` 资源，当前上限 1 MiB。 |
| POST `/_app/live`、GET Upgrade `/_app/live` | `/private/live` | Gate 先发放一次性连接票据，再经绑定转发 Upgrade，内部路径也用于关闭旧连接。使用目标的 `live` 配置。 |

`chat.html` 在 `<head>` 保留一次 `<!-- GATE_BOOTSTRAP -->`，Gate 用该标记注入授权数据和启动脚本。`data-gate-lock` 用于连接页面的锁定按钮，`data-gate-error` 用于显示模块加载失败。`radio.js` 通过 `window.gateAccess.request()` 访问 HTTP API，通过 `window.gateAccess.openLive()` 连接实时通知。日常修改前端可以直接编辑 HTML 与 JavaScript，模块作为单个入口提供给 Gate。

## 文件结构

| 路径 | 用途 |
|---|---|
| `chat.html` | 聊天页面、响应式布局、房间管理界面与内联样式。 |
| `radio.js` | 浏览器匿名身份、房间界面、消息分页和实时状态。 |
| `room.mjs` | Service Binding 的入口，以及 `Room` 类的房间权限、发言与 WebSocket。 |
| `rooms.mjs` | `RoomDirectory`、成员标识和邀请口令格式。 |
| `history.mjs` | 归档读写、待归档队列、消息缓存、分片索引和历史分页。 |
| `wrangler.toml` | Text 模块规则、GitHub 仓库设置、Secret 声明及 SQLite Durable Object 绑定与迁移。 |
| `LICENSE` | 项目许可证。 |

## 验证与部署

本地在 Gate 项目使用 `npm run dev:local`，并打开终端给出的 Night Radio 地址。普通窗口和无痕窗口可以模拟两位独立成员。验证发言、满员后旧口令失效、关闭和重新启用房间、退出和实时同步。Gate 的 `npm test` 包含模拟 GitHub 的归档、回读与缓存清理测试。

上线前核对 `ROOM`、`ROOM_DIRECTORY` 绑定与 `v1`、`v2` 迁移记录。 `v1` 建立 `Room`，`v2` 建立 `RoomDirectory`。升级沿用线上 Worker 名和已部署的命名空间，保留现有成员和房间状态。先配置数据仓库和令牌，再部署 Night Radio，最后部署依赖该绑定的 Gate。在已安装依赖的 Gate 目录运行以下 CMD 命令，按实际位置替换配置路径。

```cmd
npx wrangler secret put GITHUB_TOKEN --config ..\NightRadio\wrangler.toml
npx wrangler deploy --dry-run --config ..\NightRadio\wrangler.toml
npx wrangler deploy --config ..\NightRadio\wrangler.toml
npx wrangler deploy
```

两个 Worker 的源码若不在同一父目录，按 Gate 的本地开发说明用 `GATE_CONTENT_CONFIGS` 指定 Night Radio 的配置路径，线上由 Service Binding 引用 Worker 名。生产验收时从测试房间发送一条消息，确认新分片写入对应数据分支。实时连接不可用时，核对目标主机的 `/_app/live` 是否允许 POST 和 GET Upgrade，以及 Zone 的 WebSockets 设置。归档遇到 `Archive pending` 时，查看数据分支、私有状态和令牌是否具有写入权限。 [Cloudflare WebSockets](https://developers.cloudflare.com/network/websockets/)

## License

This project is released under the [**GNU Affero General Public License v3.0 (AGPL-3.0)**](https://www.gnu.org/licenses/agpl-3.0.html).

You are free to **use, modify, and distribute** this project, including for commercial purposes, provided that:

- You **retain the copyright and license notices**.
- You **distribute modified versions under the same license**.
- You **make the corresponding source code available** as required by the AGPL-3.0, including when modified software is used to provide a network service.

See the [LICENSE](./LICENSE) file for details.

Copyright (c) 2026 Wang Nan