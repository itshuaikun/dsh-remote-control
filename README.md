# dsh-remote-control

DeepSeek Harness (DSH) Desktop 的远程访问控制插件: 在设置面板里查看和开关 Cloudflare Tunnel 远程模式, 并显示稳定的远程登录地址.

> 这个插件是远程模式的 **UI 控制层**; 它管理本机已经配置好的 Cloudflare Tunnel 用户服务, `/go` 登录跳转服务和防休眠服务. 首次的 Cloudflare 登录与隧道创建仍需要一次命令行/浏览器授权.

## 功能

- 设置 -> 远程控制 页面
- 显示 Desktop Host 地址 (`127.0.0.1:3080`)
- 显示 Cloudflare 隧道状态, 防休眠状态, 当前 Desktop token 是否可用
- 一键开启 / 关闭远程模式
- 显示 / 复制 / 打开固定登录地址 `https://<your-host>/go`
- 自动每 5 秒刷新状态, 也支持手动刷新
- 所有 Host API 仅允许 owner Peer 访问

## 远程连接原理

### 1. 整体链路

```mermaid
flowchart LR
  B[Remote browser] -->|HTTPS| CFA[Cloudflare Access edge auth]
  CFA -->|allowed| CFE[Cloudflare edge / Tunnel]
  CFE -->|QUIC tunnel| CF[cloudflared user service]
  CF -->|/go path| H1[login-redirect helper<br/>127.0.0.1:3081]
  CF -->|other paths| H2[DSH Desktop Host<br/>127.0.0.1:3080]
  H1 -->|302 /?token=current| H2
  H2 -->|Set-Cookie| B
  B -->|Authenticated API / WebSocket| H2
  H2 --> D[DSH profile: desktop<br/>sessions / workspaces]
```

Desktop 是 Electron 壳 + 一个 Node 模式的 Host 进程:

- Electron 负责原生窗口, 更新, 托盘, 文件对话框等桌面能力
- Host 是完整的 DSH Web 应用, 提供 UI, HTTP API, WebSocket, 会话和工作区
- 默认 Desktop Host 监听 `127.0.0.1` 的随机端口
- 本方案通过 `cordis.patch.yml` 将端口固定为 `3080`, 并声明可信公网域名
- Desktop 关闭窗口只是隐藏到托盘; 退出整个应用才会停止 Host

### 2. 为什么需要固定端口, trustedHosts 和 publicUrl

DSH 的 `client-connection` 插件对每个请求执行 Host/Origin 栅栏:

- 只接受 loopback, 监听地址本身, 或 `trustedHosts` 中声明的主机名
- 浏览器带上 `Origin` 时必须与 `Host` 同源
- `sec-fetch-site: cross-site` 会被拒绝

因此 Desktop profile 需要覆盖三行:

```yaml
- id: webserver
  name: "@deepseek-ai/dsh-host-webserver"
  config:
    host: 127.0.0.1
    port: 3080
    tls: null
    compression: gzip
    compressionLevel: 1
    compressionThresholdBytes: 1024

- id: connection
  name: "@deepseek-ai/dsh-client-connection"
  config:
    trustedHosts:
      - dsh.example.com

- id: web-runtime
  name: "@deepseek-ai/dsh-web-app"
  config:
    publicUrl: https://dsh.example.com/
    surfaceContext: true
    openBrowser: false
    printUrl: true
```

- 固定端口让 DSH 登录 cookie 在 Desktop 重启后仍绑定同一监听器和权威
- `trustedHosts` 允许公网域名通过 Host 栅栏
- `publicUrl` 让 Host 打印公网登录 URL, 并让远程连接面板获得正确的对外地址
- `printUrl: true` 让每次 Host 启动时把当前 token URL 写入启动日志

### 3. Cloudflare Tunnel

用户级 systemd 服务 `dsh-remote-tunnel.service` 运行:

```text
/usr/bin/cloudflared --no-autoupdate --config ~/.cloudflared/config.yml tunnel run
```

`~/.cloudflared/config.yml` 配置两条 ingress:

```yaml
tunnel: <tunnel-uuid>
credentials-file: /home/youruser/.cloudflared/<tunnel-uuid>.json
ingress:
  - hostname: dsh.example.com
    path: ^/go$
    service: http://127.0.0.1:3081
  - hostname: dsh.example.com
    service: http://127.0.0.1:3080
  - service: http_status:404
```

- `/go` 请求进入本机 `3081` 上的登录跳转 helper
- 其他请求进入 Desktop Host `127.0.0.1:3080`
- `cloudflared` 与 Cloudflare 边缘建立 QUIC 隧道, 外面不需要开放公网入站端口

### 4. 为什么需要 `/go`, 而不是直接打开 `/?token=...`

Cloudflare Access 在应用前面做邮箱/身份验证时有两个副作用:

1. Access 拦截未认证访问并把浏览器重定向到 `*.cloudflareaccess.com` 登录页
2. Access 登录后重定向回源站时, 浏览器发送 `Sec-Fetch-Site: cross-site`, 并且 Access 可能不保留原 URL 的 query 参数

结果:

- 直接打开 `https://dsh.example.com/?token=...` 时, 初次请求会被 Access 拦截, token query 可能丢失
- Access 登录完成后回跳的请求是 cross-site, DSH 的 Host/Origin 栅栏会返回 `403 forbidden`
- 用户被迫在邮箱验证后重新粘贴一次 token, 而 token 在每次 Desktop 重启后都会变化

`/go` helper 解决这个问题:

1. 浏览器访问 `https://dsh.example.com/go` (可存为固定书签)
2. 如果尚未登录 Cloudflare Access, 先完成邮箱验证
3. Access 放行后, `/go` 由本机 `login-redirect.py` 处理, 它不经过 DSH 的 cross-site 检查
4. helper 优先从插件写入的 `~/.dsh/remote-login-url` 读取当前 token URL, 再逐一尝试验证日志里的 token; 取第一个仍被当前 Host 接受的 token
5. helper 返回 `302 Location: /?token=<current-token>` (同源相对地址)
6. 浏览器带着 Access cookie 发起同源请求到 `/?token=...`, DSH 的 Host/Origin/Origin-Site 检查通过
7. DSH Token 认证插件交换 token, 写入签名的 HttpOnly 登录 cookie, 重定向到应用
8. 后续 API 和 WebSocket 都使用这个 cookie, 不再需要 token URL

因此 `/go` 是固定的; token 即使每次 Desktop 重启变化, helper 也会自动读取最新值. 即使 Desktop 自动更新后没有把 stdout 写入日志, 插件也会在 Host 就绪时通过 `webserver/entry-url` 把当前登录 URL 原子写入 `~/.dsh/remote-login-url` (权限 0600). 如果所有 token 都失效, helper 会重定向到 `/`, 已持有 DSH 浏览器 cookie 的会话仍可直接进入.

### 5. 登录认证链

请求通过 Cloudflare Tunnel 到达 Desktop Host 后, 还会经过 DSH 自己的认证:

1. `dsh-client-connection` 校验 Host/Origin/Sec-Fetch-Site
2. `dsh-host-authentication-token` 校验:
   - URL query 中的启动 token, 或
   - 签名的 `dsh-auth-*` 浏览器 cookie
3. 认证通过后创建 owner Peer
4. 所有 Remote API 和 WebSocket 以 owner 身份访问会话, 工作区, 文件, 终端等
5. 浏览器登录 cookie 默认有效期 30 天; 签名密钥保存在 `~/.dsh/.credentials.yaml`; 固定端口与固定域名使其在 Desktop 重启后仍然有效

Cloudflare Access 是第一层门, DSH token/cookie 是第二层门. 本插件的 `/go` helper 在 Access 通过后自动完成第二层门, 所以对用户只表现为一次邮箱验证后直接进入.

> 安全提示: `/go` 会把当前 owner token 交给任何通过 Cloudflare Access 的访问者. 请确保 Cloudflare Access 应用只允许你自己的邮箱/身份, 不要对公网开放匿名或多人策略. 如果不想依赖 Access 作为唯一门禁, 可以移除 Access 应用并把 `/go` 限制在内网/SSH 隧道后面.

### 6. 防休眠

远程模式开启时, 使用 transient user unit `dsh-remote-inhibit` 运行:

```text
kde-inhibit --power
  systemd-inhibit --what=sleep:handle-lid-switch --mode=block
  --who=dsh-remote --why="DSH 远程模式" sleep infinity
```

- `kde-inhibit --power` 阻止 KDE 电源管理空闲休眠
- `systemd-inhibit` 阻止系统休眠和合盖休眠
- 屏幕锁定和关闭屏幕不受影响
- 关闭远程模式会停止该 transient unit

### 7. 插件自身架构

#### Host 端 `index.js`

注册三个 owner-only 精确路由:

| Method | Path | 作用 |
|---|---|---|
| GET | `/dsh-remote/status` | 返回配置, 隧道, 登录 helper, 防休眠, token 状态 |
| POST | `/dsh-remote/enable` | 启动 login helper + tunnel service + inhibit |
| POST | `/dsh-remote/disable` | 停止 tunnel service + login helper + inhibit |

Host 端行为:

- 使用 `ctx.webServer.register(..., auth: 'required')`, 由 DSH Connection 完成认证
- 在 handler 中检查 `peer.principal.kind === 'owner'`, 非 owner 返回 403
- 读取 `~/.cloudflared/config.yml` 获取 hostname 和 tunnel id
- 读取 `~/.dsh/logs/dsh-desktop.log` 判断当前 token 是否可用
- 监听 `webserver/entry-url`, 把当前带 token 的登录 URL 写入 `~/.dsh/remote-login-url`, 供 `/go` helper 使用
- 使用 `systemctl --user` 管理用户服务
- 使用 `systemd-run --user --unit=dsh-remote-inhibit` 管理防休眠

#### Client 端 `client.js`

- 通过 `window.__ModuleLoader__.load({ id: 'dsh-remote-control', factory(require) { ... } })` 注册浏览器插件
- 依赖 `react` 和 `settings.section` slot
- 注册设置页:

```js
ctx.slots.register({
  name: 'settings.section',
  id: 'dsh-remote-control',
  order: 30,
  label: () => '远程控制',
}, RemoteControlPanel)
```

- 页面每 5 秒请求 `dsh-remote/status`
- 按钮调用 `POST dsh-remote/enable` 或 `POST dsh-remote/disable`
- 复制/打开固定地址 `https://<host>/go`

## 目录与相关文件

```text
~/.dsh/local-bundles/dsh-remote-control/
  package.json
  cordis.patch.yml
  index.js
  client.js
  README.md
  examples/
    cloudflared-config.example.yml
    dsh-remote-tunnel.service
    dsh-remote-login.service
    login-redirect.py
    profile-patch.example.yml
```

运行时依赖的外部文件:

| Path | 作用 |
|---|---|
| `~/.cloudflared/config.yml` | cloudflared ingress 配置 |
| `~/.cloudflared/<uuid>.json` | 隧道凭据 |
| `~/.cloudflared/cert.pem` | Cloudflare 登录证书 |
| `~/.dsh/logs/dsh-desktop.log` | Desktop Host 启动日志, 保存最新 token URL |
| `~/.dsh/remote-login-url` | 插件写入的当前带 token 登录 URL, 权限 0600 |
| `~/.config/systemd/user/dsh-remote-tunnel.service` | cloudflared 用户服务 |
| `~/.config/systemd/user/dsh-remote-login.service` | `/go` helper 用户服务 |
| `~/.local/share/dsh-remote/login-redirect.py` | `/go` 登录跳转 helper |
| `~/.dsh/profiles/desktop/cordis.patch.yml` | Desktop profile 固定端口, 可信域名和 publicUrl |
| `~/.dsh/logs/dsh-desktop.log` | 由启动脚本重定向的 Desktop stdout |

## 安装

### 1. 安装 Cloudflare Tunnel

```bash
cloudflared tunnel login
cloudflared tunnel create dsh-desktop
cloudflared tunnel route dns --overwrite-dns dsh-desktop dsh.example.com
```

把 `examples/cloudflared-config.example.yml` 中的 `<tunnel-uuid>` 和路径替换为实际值, 写入 `~/.cloudflared/config.yml`.

### 2. 安装 `/go` helper

```bash
mkdir -p ~/.local/share/dsh-remote
cp examples/login-redirect.py ~/.local/share/dsh-remote/login-redirect.py
chmod 755 ~/.local/share/dsh-remote/login-redirect.py
```

把 `examples/dsh-remote-login.service` 复制到 `~/.config/systemd/user/dsh-remote-login.service`, 然后:

```bash
systemctl --user daemon-reload
systemctl --user enable --now dsh-remote-login.service
```

### 3. 安装 tunnel service

```bash
cp examples/dsh-remote-tunnel.service ~/.config/systemd/user/dsh-remote-tunnel.service
systemctl --user daemon-reload
systemctl --user enable dsh-remote-tunnel.service
```

### 4. 配置 Desktop profile

将 `examples/profile-patch.example.yml` 中的域名替换为实际域名, 追加到:

```text
~/.dsh/profiles/desktop/cordis.patch.yml
```

然后重启 Desktop. 建议仍把 stdout 重定向到 `~/.dsh/logs/dsh-desktop.log` 作为兜底; 新版插件会在每次 Host 启动时自动写入 `~/.dsh/remote-login-url`, 即使自动更新后 stdout 丢失也能让 `/go` 拿到当前 token. 例如:

```bash
mkdir -p ~/.dsh/logs
setsid nohup ~/Applications/deepseek-harness-*.AppImage >> ~/.dsh/logs/dsh-desktop.log 2>&1 &
```

### 5. 安装本插件

把本目录链接进 Desktop profile:

```bash
# 编辑 ~/.dsh/profiles/desktop/package.json:
# dependencies 加 "dsh-remote-control": "link:/path/to/dsh-remote-control"
# dsh.profile.bundles 加 "dsh-remote-control"
# 然后用 Desktop 内置 pnpm 或 dsh CLI 执行:
dsh plugin --profile desktop install
```

重启 Desktop 后, 打开 **设置 -> 远程控制**.

## API 示例

需要 owner cookie 或 token 登录后调用:

```bash
curl -s http://127.0.0.1:3080/dsh-remote/status
curl -s -X POST http://127.0.0.1:3080/dsh-remote/enable
curl -s -X POST http://127.0.0.1:3080/dsh-remote/disable
```

未认证请求返回 401; 非 owner 返回 403.

## 故障排查

| 现象 | 原因 / 处理 |
|---|---|
| Cloudflare 邮箱登录后页面显示 `403 forbidden` | 访问了 `/` 而不是 `/go`; 使用 `https://<host>/go` |
| `/go` 跳到 `/` 后仍要求登录 | DSH 浏览器 cookie 已过期, 且当前没有有效 token; 重启 Desktop 让插件重新写入 `~/.dsh/remote-login-url` |
| 设置页显示未配置 | `~/.cloudflared/config.yml` 缺失或未包含 tunnel/hostname; 先完成 `cloudflared tunnel login/create` |
| 隧道开启失败 | `journalctl --user -u dsh-remote-tunnel.service -n 100` |
| 防休眠未生效 | `systemctl --user status dsh-remote-inhibit`; 确认 `kde-inhibit` / `systemd-inhibit` 可用 |
| token 每次重启变化 | 正常; `/go` 会自动读取最新 token, 浏览器已有 cookie 通常继续有效 30 天 |
| 端口 3080 被占用 | 修改 profile patch 的 webserver.port, cloudflared config 的 service, helper 的目标/解析逻辑与 README 中对应端口 |
| 关闭远程模式后无法访问 | 正常; 在设置页重新开启, 或执行 `dsh-remote on` |

## 已知限制

- 插件不执行首次 Cloudflare 登录/隧道创建; 这些需要浏览器授权一次
- `/go` 依赖 Desktop 日志中存在最新 token URL; 如果通过应用菜单直接启动且没有重定向 stdout, helper 可能拿不到 token
- `/go` 会在 Access 之后自动发放 owner token; 必须把 Cloudflare Access 策略限制为所有者本人
- 插件只适配本机 systemd user + Cloudflare Tunnel 结构; 其他反向代理/隧道需要调整 Host 端实现
