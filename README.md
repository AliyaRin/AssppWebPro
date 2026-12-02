# 服务端认证模式：设计与重构说明

> 本文记录 AssppWeb 从「纯浏览器直连 Apple」切换到「服务端 ipatool 认证 + 下载」的完整设计，
> 包括动机、模块职责、关键链路、踩过的坑与验证方式。面向维护者。

---

## 1. 为什么要改

原始架构是**零信任**的：所有 Apple TLS 连接在浏览器内由 libcurl.js（WASM）完成，服务端只做 Wisp TCP 代理和 IPA 打包，**永远接触不到 Apple 凭据**。这个设计在登录环节必然失败，原因不在实现细节：

- Apple 的认证接口要求 **anisette / AMD 设备证明**，它由 Apple 私有 ADI runtime 生成（ipatool 通过 Apple 私有框架 `_createAuthenticateRequestParametersForAccount:` 调用）；
- 纯 JS 手写的 6 字段 plist + 自算 SAP 签名无法复现这套参数；
- 对认证端点连发 12 次**完全无签名**的请求，响应码分布为 `404 204 301 302 403 503 204 204 204 204 204 301` —— 与"签名错误"时看到的现象完全一致。这说明那是 Apple 对无效认证请求的**通用软拒绝**，不是重试次数、UA、端点或验证码时机能修复的。

同样的问题也存在于**购买与取包**：浏览器发出的 `buyProduct` 请求只带 `X-Token`/`X-Dsid`，没有 `X-Apple-I-MD` 系列设备证明，即使登录成功也会被同样软拒绝。

结论：登录、购买、下载必须整体移到服务端。**这打破了原有的零信任前提**——凭据会经过本机后端，会话以明文形式落盘。这是用户明确接受的取舍。

---

## 2. 架构对比

```
改造前
  浏览器 ──libcurl.js(WASM)──TLS──▶ Apple (auth / buy / download)
     │                                  ✗ 缺设备证明，软拒绝
     └──Wisp──▶ 后端(TCP 代理) ──▶ Apple

改造后
  浏览器 ──HTTP/SSE──▶ 后端 ──spawn──▶ ipatool ──TLS──▶ Apple (auth / buy / download)
     ▲                    │
     │                    ├─ 会话状态：backend/data/ipatool/<sessionId>/
     └──itms-services─────┴─ IPA 落盘：backend/data/packages/…，生成 manifest.plist
        (HTTPS + 本地 CA)
```

浏览器在改造后只负责 **UI、任务列表、安装跳转**；所有与 Apple 的交互都在服务端完成。原有的下载任务、进度 SSE、安装清单被完整复用，因此前端不需要重写。

---

## 3. 模块清单

### 后端新增

| 文件 | 职责 |
|---|---|
| `services/ipatoolAuth.ts` | 用 `spawn` 调用 ipatool；按 `sessionId` 隔离状态目录；识别 2FA；解析 JSON 日志；失败重试 |
| `services/appleTrust.ts` | 检测系统是否信任 Apple Root CA（按 SHA-1 指纹），未信任时给出可执行的修复提示 |
| `services/serverDownload.ts` | `ipatool download --purchase`，按落盘字节估算进度，驱动任务生命周期 |
| `services/serverVersions.ts` | `list-versions` / `get-version-metadata` 的封装与结果归一化 |
| `services/ipaMetadata.ts` | 解压 IPA 读取 `Payload/*.app/Info.plist`（二进制 / XML 均支持），取真实版本 |
| `routes/auth.ts` | `GET /api/auth/method`、`POST /api/auth/login` |
| `routes/serverDownloads.ts` | `POST /api/server/downloads` |
| `routes/serverVersions.ts` | `GET /api/server/versions`、`GET /api/server/versions/metadata` |
| `routes/ca.ts` | `/ca` 安装指引页、`/ca.crt`（DER）、`/ca.cer`、`/ca.pem` |
| `scripts/install-apple-root.*` | 把 Apple 根证书装入系统 / 用户信任库 |
| `scripts/make-local-cert.*` | 生成本地 CA 与 397 天服务器证书（SAN 覆盖所有本机 IPv4） |

### 后端改动

| 文件 | 改动 |
|---|---|
| `services/downloadManager.ts` | 新增外部任务 API：`createExternalTask` / `completeExternalTask` / `failExternalTask` / `setExternalTaskProgress` / `setTaskVersionFromPackage` / `refreshTaskVersions`；清理逻辑改为 try/catch，避免残留文件导致启动失败 |
| `routes/install.ts` | `getBaseUrl` 在 Host 为回环地址时替换为局域网 IP，并按网卡名过滤 VMware/Hyper-V/Docker 虚拟网卡 |
| `config.ts` | 加载 TLS 证书、读取本地 CA |
| `index.ts` | HTTPS 监听 + 8081 纯 HTTP 引导口；`listen` 错误可读化；启动时异步回扫历史任务版本 |

### 前端

| 文件 | 改动 |
|---|---|
| `api/auth.ts` / `api/versions.ts` | 服务端登录与版本接口封装 |
| `components/Account/AddAccountForm.tsx` | 按 `authMethod` 切换浏览器/服务端流程，2FA 时显示验证码输入 |
| `hooks/useDownloadAction.ts` | 服务端账号走 `/api/server/downloads`，隐藏「获取许可证」 |
| `utils/account.ts` | `isServerAccount`（同时认 `server` 与 `sessionId`）、`accountSupportsCountry`（服务端账号视为全区域可用） |
| `components/Layout/ErrorBoundary.tsx` | 渲染错误不再白屏，DOM 类错误单独提示 |
| `i18n.ts` / `index.html` | 同步 `<html lang>` 并禁止浏览器翻译改写 DOM |

### 启动器

`start.bat` / `start.ps1` / `start.sh`：检查 Node、依赖、ipatool、Apple 根证书 → 复用系统代理 → 首次构建 → 生成 TLS 证书 → 放行防火墙 → 启动并轮询健康检查 → 打开浏览器。重复启动会识别已有实例并直接打开，不再因端口占用而崩。

---

## 4. 关键链路

### 4.1 登录（含 2FA）

```
POST /api/auth/login {email, password}
  → ipatool auth login --non-interactive --format json --keychain-passphrase <sessionId>
  → 日志含 "2FA code is required" 且退出码为 0
  → {status:"codeRequired", sessionId}
POST /api/auth/login {email, password, code, sessionId}
  → 同一 XDG 目录继续，成功返回 {status:"ok", account:{email,name,sessionId}}
```

要点：**ipatool 在索要验证码时退出码是 0**，若先判断退出码会把它误报为登录成功。

### 4.2 状态隔离

每个 `sessionId` 对应独立目录：

```
backend/data/ipatool/<sessionId>/ipatool/
  account       账号信息（email / name / storeFront）
  cookies       apple.com 会话 cookie（明文）
  anisette-v4   设备证明
  kbsync-v1
```

通过 `XDG_STATE_HOME` + `XDG_DATA_HOME` 指向该目录实现（Windows 上 ipatool 同样读取这两个变量）。不同账号互不干扰，重启后会话仍可用。

### 4.3 下载与安装

```
POST /api/server/downloads {accountHash, sessionId, software, versionId?}
  → ipatool download --app-id … --bundle-identifier … --purchase [--external-version-id …]
  → IPA 落盘 → 读取 Info.plist 修正版本 → 任务 completed
GET /api/install/:id/manifest.plist   （HTTPS）
  → iOS 通过 itms-services:// 安装
```

---

## 5. 踩过的坑（按重要性）

| # | 现象 | 真因 | 处理 |
|---|---|---|---|
| 1 | `download Apple root: HTTP 403` | ipatool 从 `www.apple.com/appleca/...` 下载根证书，该路径被 Akamai 拦截返回 403 HTML | 从 `gsa.apple.com:443` 的 TLS 握手链取自签名 Apple Root CA，装入用户信任库；证书内置 `backend/bin/apple-root-ca.*` |
| 2 | 手机「证书无效」，电脑正常 | iOS 拒绝**有效期超过 398 天**的 TLS 服务器证书，Windows 不校验 | 服务器证书改为 397 天；`-Force` 时复用 CA，手机无需重新信任 |
| 3 | 证书能下载但装不上 | 下发的是 PEM，iOS 只对 **DER(.cer)** 弹「已下载描述文件」 | 用 `new X509Certificate(pem).raw` 转 DER 下发 |
| 4 | 历史版本报「failed to resolve the country code」 | ipatool 的商店发现请求用 `Configurator` UA，Apple 现返回 404 | 重新编译 ipatool，**仅**把商店发现的 UA 换成浏览器 UA，认证/购买/下载保持原样 |
| 5 | 前端查不到自己的下载任务 | 建任务时把 `sessionId` 当 `accountHash` 写入 | 透传 `accountHash`，IPA 文件名复用 `task.id` |
| 6 | 历史版本 3.4.0 显示成 5.3.3 | 任务沿用搜索页的"最新版本号"，历史版本只传了 external-version-id | 下载完成后从 IPA 的 `Info.plist` 读真实版本；启动时回扫历史任务 |
| 7 | 第二次双击 `start.bat` 崩 `node:events:505` | 只检查主端口，8081 引导口被占；且 PS 5.1 把 node 的 stderr 当致命错误 | 健康探测优先判「已运行」；两个 `listen` 都加 `error` 处理器；运行期 `$ErrorActionPreference='Continue'` |
| 8 | 手机打不开局域网地址 | WLAN 被判为「公用网络」，防火墙拦截入站；且 8080 是 HTTPS，Safari 输入地址默认走 http | 自动添加放行规则（限本地子网）；提供 8081 纯 HTTP 引导页 |
| 9 | 后端启动崩溃 | 清理残留包文件时 `unlinkSync` 抛异常 | 清理失败只记警告 |
| 10 | 日志全是乱码 | PS 5.1 的 `Tee-Object` 写 UTF-16 | 改为 .NET `AppendAllText` 写 UTF-8 |
| 11 | 页面白屏 `insertBefore` | 浏览器翻译插件改写了 React 管理的 DOM | `translate="no"` + 同步 `lang` + 错误边界 |

---

## 6. 运行前提

1. **代理**：`gsa.apple.com` 直连不稳定，启动时需带 `HTTPS_PROXY`（启动脚本会自动读取系统代理）。
2. **Apple 根证书**：不装则登录必失败，`start.ps1` 会自动安装。
3. **TLS 证书**：首次启动自动生成；手机需安装并**开启完全信任**。
4. **防火墙**：需放行 TCP 8080 与 8081（限定本地子网）。
5. **ipatool**：`backend/bin/ipatool.exe` 为**本地编译版**（商店发现 UA 已修补）。若换成官方 release，历史版本查询会重新报错。

---

## 7. 验证

| 项目 | 结果 |
|---|---|
| `tsc --noEmit`（前后端） | 通过 |
| 后端单测 | `ipatoolAuth` 9 项、`ipaMetadata` 4 项通过 |
| 前端单测 | 179 项通过 |
| 真实账号登录 | 通过（未触发 2FA；会话重启后仍可用） |
| 端到端下载 | 222 KB IPA，`unzip -t` 通过，manifest 正常生成 |
| 版本接口 | `list-versions` 返回按新→旧排序的外部版本号 |
| 证书链 | `openssl s_client -CAfile ca.crt` → `Verify return code: 0` |
| 手机安装 | HTTPS + 受信任 CA 后正常 |

---

## 8. 已知限制

- **进度条跳变**：ipatool 非交互模式不输出进度，只能按落盘字节估算；小文件会 0% → 100%。
- **付费 App**：预期被 Apple 拒绝（需真实支付），前端会展示苹果返回的错误。
- **凭据落盘**：会话 cookie 与 Apple ID 的登录态以明文存在 `backend/data/ipatool/`，该目录已被 `.gitignore` 排除，请勿分享。
- **只覆盖已购内容**：本方案不能安装未购买的 App，也不具备重签第三方 IPA 的能力（无证书、无 UDID）。
- **服务端会话即身份**：`sessionId` 等价于该账号的下载能力，接口层只做了格式校验，未做鉴权，务必只在本机/可信局域网运行。

---

## 9. 可继续做的方向

1. **本地上传已签名 IPA**：解析 `Info.plist` + 校验 `embedded.mobileprovision` 的 UDID，复用现有 manifest 生成逻辑（服务端不代签）。
2. **下载进度精细化**：解析 ipatool verbose 日志中的分块信息，替换按文件大小的估算。
3. **会话加密存储**：用本机密钥加密 `cookies` / `anisette`，避免明文落盘。
4. **多账号并发下载**：当前任务队列按进程内 Map 管理，可增加并发上限与队列。



## 🥰 Acknowledgments

For projects that was stolen and used heavily:

- [ipatool](https://github.com/majd/ipatool)
- [Asspp](https://github.com/Lakr233/Asspp)
- [AssppWeb](https://github.com/Lakr233/AssppWeb)
