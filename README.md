# WorkBuddy 账号管理器

桌面客户端：管理多个 WorkBuddy 账号，一键批量领取「Buddy 加油站」每日积分，可选每天定时自动签到。

数据只存在本机，令牌使用 AES-256-GCM 加密后落盘。

## 打开客户端

**方式一：双击 `dist\WorkBuddyManager.exe`**（免安装，独立窗口，推荐）

**方式二：双击 `dist\WorkBuddyManager-Setup.exe` 安装一次**，之后从桌面/开始菜单的「WorkBuddy 账号管理器」打开。
装好后启动更快，卸载走系统的「应用和功能」。

**方式三：源码方式运行**（改代码时用）

```bash
npm install
npm start        # 启动桌面客户端（Electron）
npm run web      # 只用浏览器打开 http://127.0.0.1:7788
```

数据目录：免安装版与安装版都用 `%APPDATA%\workbuddy-manager\data`；源码方式用项目内的 `data\`。

## 添加账号：从本机客户端导入

点击「添加账号」，默认进入「从客户端导入」页签：

1. 先在 WorkBuddy 桌面客户端登录该账号（支持登录多个账号后依次导入）；
2. 回到本页点「重新扫描」，列表会显示本机已登录的账号（昵称 / 脱敏手机号 / 有效期）；
3. 点「导入」，工具读取该登录态并立刻同步积分与签到状态。

读取位置是客户端自己的登录态文件：

```
%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\*.info
```

只做本机只读解析：不写回客户端文件、不打印令牌、不上传任何数据。导入后令牌会重新加密保存到数据目录。
客户端新版本若把令牌写成 `$wbEncrypted` 信封（离线无法解密），页面会明确提示，此时请在客户端保持登录后重试。

「手机号登录」页签保留了发码界面，但官方手机号验证码属于 OneID / Keycloak 授权流：
发码接口需要客户端生成的 `state_token`，验证码通过后也只返回新的 `state_token`，还要继续走网页 OAuth 换票才能拿到访问令牌，
个别号码还会要求人机验证。因此这条路径未接通，日常请用「从客户端导入」。设置里打开「演示模式」可以把整套界面跑通但不发真实请求（验证码固定 `123456`）。

## 功能

| 功能 | 说明 |
| --- | --- |
| 导入账号 | 从本机客户端登录态导入，导入后自动同步积分与签到状态 |
| 账号列表 | 昵称、脱敏手机号、积分余额、本期已签天数、签到累计积分、今日状态 |
| 一键签到 | 并发对所有启用账号领取当日积分，逐个返回成功 / 已领 / 失败 |
| 单账号操作 | 单独签到、同步、停用 / 启用、删除 |
| 运行日志 | 登录、导入、签到结果与失败原因 |
| 定时签到 | 程序保持运行时每天到点自动签到（启动即走一轮，之后按设定时间） |
| 令牌续期 | 接口返回 401 时自动用 refresh_token 续期一次并重试 |

## 用到的官方接口

| 用途 | 方法与路径 | 说明 |
| --- | --- | --- |
| 签到状态 | `POST /v2/billing/meter/checkin-activity-status` | `data.today_checked_in` / `streak_days` / `total_credits` / `daily_credit` / `active` |
| 领取签到 | `POST /v2/billing/meter/daily-checkin` | 成功 `code=0`，已领取返回非 0（按 `已签到` 幂等处理） |
| 积分余额 | `POST /billing/meter/get-user-resource-summary` | 取 `data.TotalCredits` |
| 令牌刷新 | `POST /v2/plugin/auth/token/refresh` | 请求头 `X-Refresh-Token` |
| 签到状态兜底 | `POST /v2/billing/meter/checkin-status` | 主路径失败时回退 |

请求主机取自账号登录态里的 `domain`，并加白名单（`www.workbuddy.cn` / `www.codebuddy.cn`），
避免账号记录被篡改后把 Bearer 令牌发往陌生主机。请求头：`Authorization: Bearer <accessToken>`、`X-User-Id`、`X-Domain`。

## 目录结构

```
electron/main.cjs  桌面客户端主进程：起本地服务 + 开窗口（单实例、外链走系统浏览器）
scripts/gen-icon.mjs 生成 build/icon.png 与 build/icon.ico
src/
  server.js      HTTP 接口、页面服务、定时任务（可被主进程内嵌启动）
  provider.js    官方接口适配层（签到 / 余额 / 令牌续期）+ 演示模式
  localsession.js 本机客户端登录态扫描（只读）
  store.js       账号存储（令牌 AES-256-GCM 加密）、日志
  config.js      配置加载与写入
public/          前端页面（原生 HTML/CSS/JS，无构建步骤）
data/            源码方式运行时生成：accounts.json、master.key、checkin-logs.json
dist/            打包产物：WorkBuddyManager.exe（免安装）、WorkBuddyManager-Setup.exe（安装版）
```

`data/master.key` 是加密主密钥，**删掉它等于清空所有已保存的登录态**。`data/`、`dist/` 已在 `.gitignore` 中。

## 自己打包

```bash
npm run dist          # 同时产出免安装 exe 与安装包，输出到 dist/
```

国内网络下载 Electron 很慢时，先设置镜像再打包：

```bash
set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
set ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
```

## 注意

- 积分每天只能领一次、过期不补，脚本代领属于绕过官方客户端操作，存在被判定异常、取消奖励甚至封号的风险，请自行评估后使用。
- 签到结果的判定以官方接口返回为准；状态接口偶发滞后时，领取会按「已领取」幂等返回，不会重复发奖。
- 本项目不对接任何第三方服务器，账号令牌只在本机使用。
- 端口被占用时可换端口：`PORT=8899 npm start`。
