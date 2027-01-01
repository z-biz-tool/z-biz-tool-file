# zbt-remote-relay —— 远程控制中继服务

`z-biz-tool-file`「远程控制」板块（对标 RustDesk）配套的**集合点 + 中继**服务。
它替代「每台设备要公网直连」的假设：被控端与控制端都只连中继，配对后由中继原样转发。

## 协议（JSON over WebSocket）

集合点层（中继自己处理）：

| 方向 | 消息 | 说明 |
| --- | --- | --- |
| C→S | `{type:"register", id, password, name, os}` | 被控端注册（`id` 6-20 位字母数字；`password` 4-64 位）；同 id 在线冲突返回 `error{code:"ID_TAKEN"}` |
| C→S | `{type:"unregister"}` | 下线（关闭「允许被控」） |
| C→S | `{type:"connect", id, password}` | 控制端发起连接；密码错返回 `connect-result{ok:false,code:"BAD_PASSWORD"}`，无此在线设备 `OFFLINE`，被占用 `BUSY`，同 IP 每分钟超过 30 次 `RATE_LIMITED` |
| S→C | `{type:"connect-result", ok:true, sessionId, role:"controller", peer}` | 配对成功（控制端视角） |
| S→C | `{type:"paired", sessionId, role:"host", peer}` | 被控端收到有会话进来 |
| C→S | `{type:"disconnect", reason}` | 任意一方主动断开；对端收到 `peer-disconnected{reason}` |
| C→S | `{type:"ping", t}` | 中继直接回 `pong` |

对端层（配对后中继**原样转发**，不理解内容）：

- `frame`（被控端 → 控制端）：`{type:"frame", b64, width, height, displayId, ts}` —— JPEG/base64 画面帧；画面未变化时被控端每 3 秒补发一帧保活。
- `screen-info` / `set-display` / `quality`：显示器清单、切屏、画质档位。
- `input`（控制端 → 被控端）：`{type:"input", event}` —— `mouseMove` / `mouseButton` / `wheel` 用 0~1 比例坐标 + `displayId`；`key` 用 `KeyboardEvent.code`（物理键位）+ `key` + `down`；`text` 为 Unicode 文本注入。
- `clipboard-get` / `clipboard-data`：拉取远端剪贴板文本。

## 部署（阿里云 ECS 101.37.80.51）

服务只监听 `127.0.0.1:8090`，公网由 nginx 在 `wss://relay.zopc.top` 终结 TLS（`*.zopc.top` 通配符证书）。

```bash
# 本机（Windows，Git Bash）
scp services/remote-relay/server.js services/remote-relay/package.json zifang@101.37.80.51:zbt-remote-relay/

# 服务器上首次安装依赖（npm 走 npmmirror）与 systemd 单元
ssh zifang@101.37.80.51
cd ~/zbt-remote-relay && npm install ws@8 --registry=https://registry.npmmirror.com
sudo systemctl restart zbt-remote-relay   # 单元：/etc/systemd/system/zbt-remote-relay.service
curl -s http://127.0.0.1:8090/healthz
```

nginx 站点：`/etc/nginx/conf.d/remote-relay.conf`（`server_name relay.zopc.top` → `http://127.0.0.1:8090`，
带 `Upgrade`/`Connection` 头与 3600s 读写超时，`proxy_buffering off`）。

与旧的 `remote.zopc.top`（账号体系信令服务）**互不影响**：旧服务保持原样，新中继是独立端口、独立域名。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | 监听地址 |
| `PORT` | `8090` | 监听端口 |
| `MAX_PAYLOAD` | `16777216` | 单条 WS 消息上限（字节） |
| `CONNECT_LIMIT` | `30` | 每 IP 每分钟连接尝试次数（含错密码） |
| `CONNECT_WINDOW_MS` | `60000` | 限流窗口（毫秒） |

## 安全边界

- 密码只在内存里存 SHA-256 摘要，用 `crypto.timingSafeEqual` 比较；不回显、不写日志。
- 输入事件只转发给**配对成功**的对端；未配对连接发任何业务消息都回 `error{code:"NOT_PAIRED"}`。
- 公网只有 443/tls 上的 `relay.zopc.top`；`8090` 只绑回环。
- 密码校验通过即视为被控端已同意（与 RustDesk 的「输入正确密码即连接」模型一致）；被控端可随时断开或锁定输入。

## 健康检查

`GET /healthz` → `{"ok":true,"service":"zbt-remote-relay","uptimeSec":..,"online":..,"devices":..,"sessions":..,"totalConnections":..}`
