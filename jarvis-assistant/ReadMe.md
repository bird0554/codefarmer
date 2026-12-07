# Aster 个人管家

Aster 是一个独立的 React + Vite 产品原型，面向工作与生活中的事项管理。它把自然语言输入、流程拆解、阶段提醒、协作交接和隐私空间放在同一个工作台里。

## 目录结构

```text
jarvis-assistant/
  index.html                  Web 入口、字体和 PWA manifest 引用
  package.json                Vite、React、TypeScript、lucide-react 依赖与命令
  vite.config.ts              本地开发和预览端口配置
  src/main.tsx                React 挂载入口
  src/App.tsx                 工作台状态、任务流程、协作和通知交互
  src/styles.css              响应式视觉系统与组件样式
  src/vite-env.d.ts           Vite 静态资源和环境类型声明
  public/manifest.webmanifest 可安装 Web App 描述
  public/sw.js                基础 Service Worker 和通知点击回到应用
  mobile/                     Expo + React Native 手机端，含 EAS APK/AAB 发布配置和 Windows 一键构建脚本
```

## 启动

需要 Node.js 20 或更高版本。

```powershell
Set-Location D:\mycodexprj\jarvis-assistant
npm ci
npm run dev
```

打开 <http://localhost:5176>。`npm run build` 可生成生产构建，`npm run preview` 可预览构建结果。

## 主要交互

- 在顶部输入框描述目标，点击“拆解任务”会生成一组可推进的阶段步骤。
- 项目当前阶段可以直接完成，Aster 会把下一阶段设为当前任务并保留在 `localStorage`。
- 左侧可以切换工作、生活、共享协作和私人空间。事项支持标记完成。
- “Aster 的建议”可以模拟生成速览、提醒和权限查看动作。
- 铃铛按钮会请求浏览器 Notification 权限。侧栏的“安装到设备”会调用浏览器的 PWA 安装提示。

## 能力边界

当前版本是可交互的前端原型，流程拆解使用本地模板，数据保存于浏览器本地存储。接入真实模型时，需要增加服务端工作流编排接口、用户登录和数据库。

普通网页无法保证手机息屏后的语音唤醒。此版本提供可安装 PWA、Service Worker 和通知授权基础能力。要实现锁屏语音唤醒，需要 Android/iOS 原生应用、系统麦克风权限和后台能力。

手机端运行、EAS 发布环境初始化、`configure-eas` 配置脚本和一键生成 APK 的说明见 [mobile/README.md](mobile/README.md)。首次发布需在交互终端登录 Expo 并初始化 EAS 项目，之后双击 `mobile/scripts/build-apk.cmd` 即可等待 APK 云构建并取得下载地址。无人值守构建需先初始化 EAS 项目并配置 `EXPO_TOKEN`。离线演示 APK 使用独立 profile，Google Play 使用 `mobile/scripts/build-production.cmd` 生成自动递增版本号的 AAB。
