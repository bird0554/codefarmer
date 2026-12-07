# Aster 手机端

这是 Aster 的 Expo + React Native 手机应用，和上一级 `jarvis-assistant` Web 工作台共享产品概念。手机端使用原生组件，支持 Android、iOS 和 Expo Web 预览。

## 运行

```powershell
Set-Location D:\mycodexprj\jarvis-assistant\mobile
npm install
npm run start
```

在 Expo DevTools 中选择 Android 模拟器、已连接的 Android 设备，或使用 Expo Go 扫码。也可以直接执行 `npm run android`。iOS 本地构建需要 macOS，Windows 上可使用 EAS 云构建。
运行 `npm run lint` 和 `npm run typecheck` 检查手机端代码。

## 工程文件

- `app/`：Expo Router 页面和导航布局
- `src/`：工作流状态、API 请求、数据类型和界面组件
- `components/`：通用 React Native 组件与平台适配 hook
- `assets/`：应用图标和启动画面
- `scripts/configure-eas.ps1`：登录、关联 EAS 项目并同步远程 API 地址
- `scripts/build-apk.ps1`：检查并提交 Android 内测 APK 云构建
- `scripts/build-production.ps1`：检查并提交 Google Play AAB 云构建
- `eas.json`：开发、内测和生产构建 profile

## 一键生成 APK

项目已经配置 Android 包名 `com.aster.assistant`、EAS `preview` APK 环境和远程签名流程。首次构建时，脚本会引导登录 Expo、关联或创建 EAS 项目，并把 APK 的 API 地址配置到 EAS `preview` 环境。需要同时配置全部环境时先运行 `scripts/configure-eas.cmd`。Windows 双击 `scripts/build-apk.cmd` 后按提示输入服务地址，或在 PowerShell 中执行：

```powershell
Set-Location D:\mycodexprj\jarvis-assistant\mobile
./scripts/build-apk.ps1 -ApiUrl 'https://你的服务域名'
```

脚本会先执行 `npm ci`，再进行 Expo 配置检查、ESLint、TypeScript 检查、Expo Doctor，最后提交 EAS Android APK 构建。首次运行需要 Expo 账号和网络连接，EAS 会引导关联项目和生成 Android 签名凭据。设置 `EXPO_TOKEN` 与 `EXPO_PUBLIC_API_URL` 后，脚本会自动使用非交互模式。API 基础地址是应用公开配置，模型供应商密钥必须只保存在服务端。

首次单独配置全部 EAS 环境可运行 `scripts/configure-eas.cmd -ApiUrl https://你的服务域名`。构建脚本只更新当前 profile 的地址。脚本默认等待云构建完成并在 EAS 输出下载地址，使用 `-NoWait` 可只提交任务。只生成离线演示 APK 时可以执行 `./scripts/build-apk.ps1 -AllowLocalFallback`，该包使用独立的 `preview-offline` profile，通过 `EXPO_PUBLIC_OFFLINE_DEMO` 忽略远程模型服务，也不会修改 `preview` 的 API 地址。

## 商店发布包

Google Play 使用 AAB，不使用 APK。执行 `scripts/build-production.cmd` 或：

```powershell
$env:EXPO_PUBLIC_API_URL = 'https://你的服务域名'
./scripts/build-production.ps1
```

EAS 配置位于 `eas.json`。`development` 用于开发构建，`preview` 生成内部测试 APK，`preview-offline` 生成离线演示 APK，`production` 生成商店 AAB。每个 profile 映射到对应 EAS 环境，配置脚本使用 `eas env:set` 更新当前 profile 的 API 地址。API 地址会随应用公开，API 密钥必须只保存在服务端。

## 真实模型服务

设置服务端地址后，顶部输入框会请求 `POST {EXPO_PUBLIC_API_URL}/api/workflows/decompose`。本地开发时将该值设为 PowerShell 环境变量，发布脚本会同步到对应 EAS 环境：

```powershell
$env:EXPO_PUBLIC_API_URL = 'http://电脑局域网地址:8000'
npm run start
```

接口请求体为 `{ "goal": "...", "locale": "zh-CN" }`，返回 `title`、`summary` 和 `steps`。服务端应保存模型密钥、完成登录和权限校验，手机端不保存供应商密钥。没有配置地址时，应用会使用本地流程草案，便于离线演示。

## 当前能力

- 今日工作台、项目完整流程、待处理事项和设置四个原生页面
- AsyncStorage 保存任务和项目状态
- 阶段完成、添加步骤、共享/私人切换
- Expo 本地通知权限和提醒通道
- 真实服务端接口预留

Android 和 iOS 的远程推送还需要开发构建、APNs/FCM 凭据和服务端推送任务。手机息屏后的常驻热词唤醒不由 Expo JavaScript 层保证，后续需要平台原生模块、麦克风权限和后台能力。
