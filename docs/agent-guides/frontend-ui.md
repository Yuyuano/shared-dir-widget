# 前端 UI 与交互（React）

> 适用范围：`src/`（React + TypeScript + Vite）。前端只负责展示和用户操作，不实现任何变更判定逻辑。
> 关联：[架构基线](../architecture.md) · [事件契约](emit-and-events.md) · [Tauri 壳](tauri-shell.md)

## 1. 技术栈与目录

- React 19、TypeScript、Vite；状态用 `useReducer` + Context，不引入额外状态库。
- Tauri API：`@tauri-apps/api/core`（`invoke`）、`@tauri-apps/api/event`（`listen`）、`@tauri-apps/api/window`（置顶 / 隐藏 / 关闭）。
- 样式使用原生 CSS 变量与 `src/styles/global.css`，不引入重量级 UI 框架；图标是 `src/components/icons.tsx` 内的内联 SVG。

```
src/
├── main.tsx
├── App.tsx
├── components/
│   ├── TitleBar.tsx       # 拖拽 + 模式切换 / 置顶 / 最小化到托盘 / 关闭到托盘
│   ├── StatusBar.tsx
│   ├── ChangeTimeline.tsx
│   ├── RecentPanel.tsx    # large 右栏：状态 / 今日统计 / 共享目录 / 最近变更
│   ├── SearchBar.tsx
│   ├── SearchResults.tsx
│   ├── FileBrowser.tsx
│   ├── ContextMenu.tsx    # 打开 / 运行 / 资源管理器显示 / 复制路径
│   ├── BatchCard.tsx
│   ├── RecoveryDivider.tsx
│   ├── OfflineBanner.tsx
│   ├── BackgroundBackdrop.tsx # 预设 / 自定义图片背景图层（默认材质不渲染）
│   ├── BackgroundSettings.tsx # 设置面板内的“窗口背景”区域与实时预览
│   ├── BackgroundCropEditor.tsx # 大窗裁剪 / 便签选区编辑器（拖拽、键盘、比例约束）
│   ├── SettingsPanel.tsx
│   ├── ErrorBoundary.tsx
│   └── icons.tsx
├── hooks/
│   ├── useScanEvents.ts
│   ├── useWindowChrome.ts
│   ├── useWindowFocus.ts  # 窗口激活 / 失焦，驱动材质双态
│   ├── useWindowMode.ts   # note / large：调 Rust set_window_mode，持久化模式
│   ├── useBackground.ts   # 背景偏好 + 自定义图片的本地持久化与错误回退
│   └── useFileSearch.ts   # 180ms 防抖 + 过期响应丢弃
├── lib/
│   ├── events.ts      # ScanEvent / FileDto 类型与 listen 封装
│   ├── reducer.ts     # 纯函数事件归约
│   ├── api.ts         # invoke 封装、SearchHit / BrowseListing、错误归一
│   ├── background.ts  # 背景模型、校验、localStorage / IndexedDB 存储
│   └── format.ts      # 时间/大小/路径格式化
└── styles/
    ├── global.css     # 设计 token、布局与组件样式
    └── background.css # 背景艺术渐变、图层、设置区与预览样式
```

### 1.1 视觉语言：Fluent 2 的克制 + Linear/Raycast 的密度

参考 [Fluent 2](https://fluent2.microsoft.design/)、[Windows 材质指南](https://learn.microsoft.com/en-us/windows/apps/design/signature-experiences/materials) 与 [Tauri 窗口定制](https://v2.tauri.app/learn/window-customization/)：

- **材质**：窗口用 Windows Acrylic（Rust 侧 `set_effects`）；外形由 DWM 负责（`DWMWCP_ROUND` + 系统阴影，不使用窗口区域），CSS 外层不画圆角。WebView 背景透明，`.app` 只叠很薄的中性层（激活态约 0.22 不透明度）；系统背板在窗口非激活时会退化成纯色，因此用 `data-active` 做**失焦双态**，失焦切到更实的中性层而不是继续叠白。不要整窗高饱和渐变，也不要用不透明底色盖住 Acrylic。
- **自定义背景**：默认材质仍直接透出 Acrylic；选择内置氛围或自定义图片时，由 `BackgroundBackdrop` 在 `.app` 内渲染独立背景层与主题自适应遮罩。自定义图片支持大窗裁剪与便签独立选区（保留“自动缩放”为可选），有裁剪时用双图层交叉过渡。背景不能盖住内容或拦截交互，也不能把默认材质的亚克力永久铺死；详见 §1.3。
- **排版**：`Segoe UI Variable Text` 优先；正文 12–12.5px，辅助信息 10–11px，标题 12.5–13px；数字统一 `font-variant-numeric: tabular-nums`。不靠字号层级“喊话”，靠灰度与字重分层。
- **间距与圆角**：4px 基线；窗口 14px、卡片 9px、控件 6px、胶囊 999px。行高 31–40px，标题栏 40px，状态条 31px，底部 25px。
- **颜色**：中性层 + 单一强调色（Light `#0078D4`，Dark `#60CDFF`）；语义色只用于类型/状态（新增绿、修改琥珀、删除红、移动蓝），不允许只靠颜色传达含义。
- **密度**：每条变更一行主信息 + 一行弱化元信息；复制等动作 hover/focus 才出现；批量事件折叠成 31px 汇总行。避免每条变更一张大卡片。
- **动效**：新变更入场 420ms（淡入 + 上移 6px + 语义色高亮衰减）、设置抽屉 160ms、模式切换 200ms（前端按 rAF 逐帧推进 Rust 窗口尺寸）；状态点 pulse 1.2s；尊重 `prefers-reduced-motion`。单批新增 > 8 条时不播逐条动画。
- **深/浅色**：跟随系统 `prefers-color-scheme`；两套 token 都需通过可读性检查（正文对比度 ≥ 4.5:1）。

### 1.2 双模式、检索、浏览与摘要栏

- **note**：340×430 只读便签。只保留标题栏、状态条和变更流；设置、检索、右键文件操作全部隐藏，复制按钮也隐藏。用于常驻提醒。
- **large**：760×560 主界面。顶部“变更 / 浏览”页签 + 检索框；左侧内容区，右侧 270px“最近变更 / 共享目录”摘要栏；设置面板只在此模式打开。
- **模式切换**：`useWindowMode` 先让 React 完成新形态首帧绘制（double rAF），再调 Rust `set_window_mode(mode, animate, seamless)` 拿过渡令牌，随后每帧等上一帧绘制完成后调 `step_window_mode(token, progress)` 推进 200ms ease-out-cubic 尺寸与位置过渡；模式持久化到 localStorage（Rust 另存 `window-mode.json` 供冷启动定尺寸）。渲染了自定义 / 预设背景时传 `seamless=true`：Rust 过渡期间临时清除系统亚克力背板，App 用 `data-seamless-resize` 给 `.app` 实心主题底色和 8px 圆角，WebView 尚未画到的区域透明露出桌面而不是灰色空白带；过渡结束恢复背板。切换为 note 时关闭设置、清空检索和右键菜单。默认进入 large，用户可收起为便签。
- **摘要栏**：`RecentPanel` 只做展示，不调 `invoke`：状态（复用状态文案 + 未读胶囊）、今日新增/修改/删除/移动计数、共享目录列表、最近 5 条变更（单击打开、右键菜单）。**后端没有 per-root 状态，摘要栏不得伪造**，离线只在全局层级表达。
- **新变更入场**：时间线里新到的条目播一次 420ms 入场动画（淡入 + 上移 6px + 语义色高亮衰减），让人注意到新变化；同批新增 > 8 条时整批不播（大拷贝防抖）。首次挂载只登记不播，`prefers-reduced-motion` 下全关。
- **检索**：`useFileSearch` 做 180ms 防抖并丢弃过期响应；结果只来自内存索引（路径/名称，不读内容）。`Ctrl+K` 聚焦，`Esc` 清空。引擎未运行时展示错误，不伪造结果。
- **文件浏览**：`FileBrowser` 调 `browse_dir` 读取真实目录，面包屑 + 上一级 + 刷新；目录单击进入，文件双击打开。多根时点击面包屑根名循环切换根（暂用轻量切换，不额外占工具栏空间）。
- **右键菜单**：`ContextMenu` 提供“打开 / 运行”（`open_path(action=open|run)`）、“在资源管理器中显示”（`reveal`）、“复制路径”。只在 large 模式启用；note 模式保持只读。所有路径由后端再次校验在根内，前端不拼 shell 命令。
- **动效边界**：模式切换由前端 requestAnimationFrame 逐帧推进 Rust 尺寸 / 位置过渡 200ms（不是整窗 CSS 缩放），避免原生窗口抢在 WebView 绘制前面；自定义裁剪图层的形态切换用 180ms 淡入配合（见 §1.3），不再用 JS 逐帧重排背景；列表行、菜单用 120–560ms 的克制过渡；`prefers-reduced-motion` 下关闭 pulse、入场动画、尺寸补间与背景交叉过渡（直接落位）。

### 1.3 自定义背景

- **选项**：默认材质 + 4 套内置氛围（`mist` 晨雾、`aurora` 极光、`dusk` 暮色、`lake` 湖光）+ `custom` 自定义图片。默认材质不渲染 `BackgroundBackdrop`，继续使用 Rust Acrylic；其余选项在 `.app` 内渲染 `.app__backdrop`（`z-index: -1`，`.app` 需 `isolation: isolate`），由主题自适应遮罩辅助保证文字可读，透明度 100% 时整个背景层淡出为默认材质。
- **可调参数**：模糊 `0–24px`（默认 0）、透明度 `0–100%`（默认 0；越高越透明，100 完全透出默认材质）、遮罩 `35–85%`（默认 55）、亮度 `50–150%`（默认 100）、饱和度 `0–200%`（默认 100）。值在读写时按各自闭区间四舍五入归一化，旧记录缺少的新字段补默认值。默认材质不使用这些参数，UI 禁用全部 5 个滑杆但保留已选值。`BackgroundBackdrop` 把透明度 / 亮度 / 饱和度换算为 `--bg-opacity = (100 - transparency) / 100`、`--bg-brightness = brightness / 100`、`--bg-saturation = saturation / 100`，与 `--bg-blur` / `--bg-dim` 一起驱动共享的 `.app__backdrop*` 样式。
- **自定义裁剪与便签选区**：`BackgroundCrop = { large: CropRect | null; noteMode: 'auto' | 'custom'; note: CropRect | null }`，`CropRect` 为相对原图宽高的归一化 `{x,y,width,height}`（0–1，越界夹回 / 退化的选区回退自动）。最小尺寸只约束**较长归一化边** ≥ 0.05（`MIN_CROP_SPAN`）：极端宽高比图片（如 4000×200 全景）按窗口比例得到的合法选区短轴必然更小，不能因此判成退化；缩放 / 框选与归一化使用同一规则。`large=null` 表示整图 CSS `cover`（原行为）；`noteMode='auto'` 保留原来的自动缩小画面：没有大窗裁剪时仍是整图 `cover`，有大窗裁剪时取大窗选区在便签比例内的居中 `cover` 作为便签取景（需要图片像素尺寸，来自 `<img>` 的 `naturalWidth/naturalHeight`）。`noteMode='custom'` 时使用 `note` 选区。编辑时选区锁定目标窗口宽高比（大窗 760:560、便签 340:430），不拉伸图片。`normalizeBackgroundCrop` 对不可信输入整体归一化并在 `custom` 缺合法 `note` 时回退 `auto`。
- **裁剪入口与交互**：只有已有自定义图片时才显示“裁剪”按钮；点击后在设置表单内展开 `BackgroundCropEditor`。顶部可切“大窗 760×560 / 便签 340×430”；大窗可直接拖拽；便签侧用单选“自动缩放（原行为）/ 自定义选区”，选自动时选区只读虚线显示，选自定义后可编辑。选区框内拖动平移，8 个边缘 / 角手柄缩放，在图片空白处拖动直接框选新区域；选区上方向键移动 1%（Shift 2%），Shift + 方向键缩放（向左 / 上缩小，向右 / 下放大）。编辑为本地草稿，只有「应用裁剪」才经 `onApplyCrop` 保存（并带上 `<img>` 量到的像素尺寸），「恢复自动取景」按当前目标清掉自定义（大窗 → `large:null`，便签 → `noteMode:'auto'` 并清 `note`）；「取消」丢弃草稿。离开 / 更换图片 / 移除图片 / 恢复默认会关闭编辑器；换图、移除图片、恢复默认都会把裁剪重置为默认全部自动。
- **入口与生效**：设置抽屉顶部的“窗口背景”区域，预览右侧为选项和图片操作，下方为 5 个调节滑杆；修改即时预览并自动保存，独立于监控配置表单的“保存 / 取消”。“恢复默认”重置为默认材质及全部默认参数（0 / 0 / 55 / 100 / 100）并清空裁剪（保留已上传图片）；“移除图片”才真正删除 IndexedDB 记录，当前为 `custom` 时回退默认材质，否则保留原预设。预览上方可切换“大窗 / 便签”形态，预览框宽高比随形态变化（760:560 / 340:430），并按当前形态渲染对应裁剪选区，这样便签自定义区域在设置里也能准确预览。
- **图片约束**：单张 ≤ 8 MB；仅接受 JPG / JPEG / PNG / WebP / GIF / BMP，明确拒绝 SVG 与其它类型。除 MIME / 扩展名外，读取后还校验 PNG / JPEG / GIF / WebP / BMP 文件签名，改名伪装的 SVG 或损坏字节会被拒绝；合法图片读取为 `data:` URL 后存入 IndexedDB，不经过 Rust、不上传网络。裁剪编辑器在 `<img>` `onLoad` 时记录 `naturalWidth / naturalHeight` 并在应用裁剪时随图片记录保存（`width` / `height` 为可选正整数、≤ 1,000,000，旧记录可缺省）；缺尺寸时便签自动取景回退整图 `cover`，不崩溃。图片读取 / 写入失败、记录损坏或 `custom` 但图片缺失时显式提示并回退默认材质（设置打开时在区域顶部展示，设置关闭时在 App 顶部错误条展示），不阻塞挂件主流程。
- **持久化**：偏好（仅 `{version, choice, blur, transparency, dim, brightness, saturation}`）写 `localStorage` 键 `shareddir.widget.background`；裁剪写独立键 `shareddir.widget.background.crop`（只含 `large / noteMode / note`，解析归一化、损坏回退默认）；图片写 IndexedDB 库 `shareddir-widget-background`、store `images`、key `custom`（记录 `{dataUrl, name, width?, height?}`）。`localStorage` 写失败只在本次会话生效并提示；`IndexedDB` 不可用时允许浏览预设，选图时报可读错误。它不进入 `ScanConfig`，不经过 `update_config`。
- **裁剪渲染与流畅过渡**：无裁剪时仍走原来的单图层 CSS `cover`（模式切换时浏览器逐帧重算，保持原来自动缩小的观感）。有裁剪时 `BackgroundBackdrop` 渲染两张同源图层（`data-crop-layer='large' | 'note'`）并由 `data-mode` 控制：当前图层 `z-index:1` 用 180ms 淡入覆盖仍保持不透明的旧图层，180ms 后才隐藏旧层——避免对称交叉淡入淡出造成两层同时半透明、透出底色的闪暗。裁剪层的 `background-size` / `background-position` 用 `cqw / cqh` 容器单位与归一化选区计算（`.app__backdrop` 是 `container-type: size` 的尺寸容器），所以 200ms 窗口尺寸补间期间由 CSS 每帧重算，不用 JS 逐帧写样式；自定义 / 预设背景在缩放期间由 Rust 临时清除亚克力背板（`seamless`），未绘制区域透明露出桌面，不出现灰色空白带；非激活图层 `visibility: hidden` 不参与栅格化。记录里有图片 `width/height` 时（`--bg-image-aspect` + `app__backdrop__art--aspect-fit`），窗口被手动拖成非标准宽高比也按选区中心等比 `cover`（`Sx = max(W / w, H × imageAspect / h)`），不拉伸；标准窗口比例下两条分支相等，与精确选区映射一致。选区贴到图片边缘时没有更多像素可溢出，模糊由透明底自然过渡。`prefers-reduced-motion` 下关闭所有图层过渡和设置区入场动画。
- **裁剪可访问性**：目标切换用带 `aria-pressed` 的按钮；便签方式是原生单选框；选区框 `role="group"`、可聚焦并带中文 `aria-label` / 提示说明，键盘可移动与缩放；手柄仅鼠标增强（`aria-hidden`），键盘路径不依赖手柄；另有读数文案展示左 / 上 / 宽 / 高百分比；图片解码失败显示 `role="alert"` 并禁用应用。
- **预览与安全**：设置面板会在区域左侧展示与真实窗口相同结构的小预览（含 5 个自定义参数与示例文字；透明到 100% 时露出默认材质近似），因为打开设置会遮住整窗；只把严格校验过的图片 `data:` URL 拼入 CSS / `src`，禁止 `dangerouslySetInnerHTML`。文件名仅作文本展示并清洗 / 限长。沿用现有 CSP（`img-src 'self' data:`、`style-src 'self' 'unsafe-inline'`），不新增 capability、`fs` / `shell` 权限、asset protocol 或远程资源。
- **可访问性**：背景选项为带 `aria-pressed` 的按钮，选中态同时用描边与对勾表达；文件输入有可访问标签；滑杆为原生 range、键盘可调并显示当前数值；错误使用 `role="alert"`，保存中状态为 `aria-live="polite"`；`prefers-reduced-motion` 下不新增持续动画。


### 1.4 新增面板与入口

- **诊断页签**（`DiagnosticsPanel`）：按根展示信号模式、条目 / 待确认、最近校验与耗时、
  下次重试、跳过删除、读取失败、通知异常、降级次数、Pending 淘汰数；每根可单独“校验”，
  面板底部提供“检测可达性”。只在面板打开时每 3 s 轮询 `get_status`。
- **暂停**：状态条上的暂停按钮与托盘“暂停提醒”共用 `set_paused`；暂停时状态点走 idle
  样式、文案显示“已暂停”，恢复时会强制补一次全量校验。
- **时间线筛选与导出**（`TimelineToolbar`）：按类型 chip + 按根下拉筛选，CSV 导出带 BOM。
- **设置扩展**：排除规则文本框、桌面通知开关（总开关 + 三类细分）、开机自启、
  可达性预检、配置导入 / 导出、清除变更历史。
- **右键**：“忽略此类文件”只把规则写进草稿并打开设置，必须用户确认后保存。

## 2. 状态模型

```ts
type ScanState = 'online' | 'offline' | 'indexing' | 'idle';

interface TimelineEntry {
  id: string;
  kind: 'added' | 'modified' | 'removed' | 'moved' | 'batch';
  root: string;
  path: string;
  name: string;
  isDir: boolean;
  size: number | null;
  mtime: string | null;
  receivedAt: number;   // 本地接收时间，用于排序
  group?: string;       // 离线恢复分组 id
  batch?: { count: number; sample: FileDto[]; huge: boolean };
}

interface UiState {
  status: ScanState;
  statusDetail?: string;
  timeline: TimelineEntry[];   // 硬上限 500
  recovery: { root: string; missedCount: number } | null;
  unread: number;
  error?: string;
}
```

- 时间线按接收时间倒序展示；跨批次不依赖后端时间戳排序。
- 上限 500 条，超出丢弃最旧条目；如需完整历史，调用 `get_recent_changes` 拉取最近 1 000 条，而不是无界缓存。

## 3. 事件接入（React 关键点）

```tsx
useEffect(() => {
  let disposed = false;
  let unlisten: UnlistenFn | undefined;

  (async () => {
    unlisten = await listen<ScanEvent>('scan://event', (e) => {
      if (!disposed) dispatch({ type: 'event', event: e.payload });
    });
    if (disposed) { unlisten(); return; }

    // 先监听、再启动，避免漏掉启动期间的 indexing/online
    const config = await invoke<ScanConfig>('get_config');
    if (config.roots.length > 0) {
      await invoke('start_scan', { roots: config.roots, config });
    }
  })();

  return () => { disposed = true; unlisten?.(); };
}, []);
```

- **React 18 StrictMode 会二次挂载 effect**：用 `useRef` 守住“只启动一次”，cleanup 必须正确解绑监听；开发环境验证不会出现双份事件或两次 `start_scan`。
- 不要在 render 阶段调用 `invoke`/`listen`；不要忘记处理 Promise 拒绝（离线、权限、窗口关闭）。
- 事件 reducer 必须是纯函数，未知 `type` 忽略并计数，不能让异常冒泡导致监听器失效。

## 3.1 启动失败的显式状态

`useScanEvents` 把启动阶段失败分为 `listen` / `config` / `start` 三类暴露给 App：

- App 在 `failure !== null` 时渲染“监控未能启动 + 重试启动”，而不是停在骨架屏；
- `start_scan` 失败会把乐观设置的 `indexing` 回退成 `idle`，避免永远显示“索引中”；
- 启动（或无需启动）后总会调用一次 `get_status` 同步真实状态与暂停标志；
- 启动时读一次 `get_history` 恢复上次时间线，失败只降级不阻塞。

## 3.2 通知

`useNotifications` 只在窗口不在前台且未暂停时发通知，按“新增/修改、批量、离线恢复”
分三类开关，同类通知 4 s 内只发一条；只有真实 `offline → online` 边沿才通知“已恢复”，
全量校验的 `indexing → online`、暂停恢复与启动建树不误报；掉线与恢复使用独立节流通道；
权限在启用通知时才申请，未授予时设置面板给出明确指引。

## 4. 启动与关闭流程

1. 挂载 → 注册 `scan://event` 监听。
2. `get_config` 读取持久化配置；无根时进入 `idle` 并打开设置。
3. `start_scan`；期间显示 `indexing`，完成后 `online`。
4. 窗口行为（`useWindowChrome` + Rust 壳）：窗口 `skipTaskbar: true`，任务栏不出现按钮；托盘图标常驻。
   - 置顶按钮切换 `setAlwaysOnTop`，状态存 `localStorage`，默认置顶。
   - 最小化按钮隐藏到托盘；关闭按钮调用 `window.close()`，Rust 的 `CloseRequested` 阻止销毁并隐藏；只有托盘菜单“退出”真正退出。
   - 卸载/页面销毁 → 解绑监听；引擎生命周期由窗口隐藏/托盘不销毁，只有退出才 `stop_scan`。
5. 命令失败：顶部错误条 + 重试按钮，不静默吞错。

## 5. 组件职责

### TitleBar

- 40px 无边框标题栏：`data-tauri-drag-region` 拖拽区 + 品牌 / 状态胶囊 + 置顶 / 最小化 / 关闭三个 26px 图标按钮。
- 置顶按钮 `aria-pressed`，active 态使用强调色软背景；最小化与关闭都标注“到托盘”，与 Rust 行为一致。
- 不要把按钮放进 drag region 的可拖拽目标里；窗口动作失败时静默回退，不影响挂件可用性。

### StatusBar

- 状态点 + 文案（`在线/离线/索引中/空闲`）+ `detail`（如“2/3 个根离线”“通知不可用，仅轮询”）。
- 未读胶囊可点击标记已读；“立即校验”调用 `rescan_now`；设置打开抽屉。
- 离线时用醒目但不刺眼的横幅，常驻而非 toast。

### ChangeTimeline

- 按日期/根分组；新增/修改/删除/移动使用不同图标与颜色，但不要只靠颜色传达信息。
- 批量事件渲染为 `BatchCard`；`recovered` 插入 `RecoveryDivider`，其后的补报归入同一组，直到同根 `status: online`。
- 行内动作：复制 UNC 路径；“打开/定位”如实现，必须走受控命令并校验路径位于已配置根之下，不启用通用 shell 权限。
- 列表上限 + 虚拟滚动（条目多时）；不要把 500 条全部挂载 DOM。
- 新条目入场动画按 id 判定，只在挂载之后新增的条目上播一次；同批 > 8 条不播，避免大拷贝时整屏抖动。

### RecentPanel

- large 模式右侧 270px 摘要栏，纯展示组件：状态 + 今日计数 + 共享目录 + 最近 5 条变更。
- 计数只用本地时间线推算（`receivedAt` 属于今天），不额外请求后端；后端没有 per-root 状态，不得臆造。
- 最近变更行单击走 `open_path`，右键复用 `ContextMenu` 契约；空状态克制。

### BatchCard

- 展示 `count`、`sample` 前 20 条、是否 `huge`；默认折叠，展开显示样本与“还有 N 项”。
- 不提供“展开全部”——后端并未传输全量，避免前端臆造。

### SettingsPanel

- 受控表单：根列表、全量周期、稳定性次数、批量阈值、聚合窗口等；前端校验与后端保持一致（UNC、非空、去重、不嵌套）。
- 保存流程：`update_config` → 若 roots 改变且监控运行中，提示“需要重启监控”，执行 `stop_scan` → `start_scan(新 roots, 新 config)`。
- 标注“需重启生效”的字段；不要假装热更新成功。
- 表单顶部嵌入 `BackgroundSettings`：背景设置由 `useBackground` 独立管理并自动保存，不参与扫描配置的校验或“保存 / 取消”；关闭设置后新背景继续生效。

## 6. 交互与视觉

- 便签形态：窗口小、常驻、可选置顶；布局固定为“标题栏 / 状态条 / 变更流 / 底部状态”，只有变更流滚动；标题栏可拖拽（`data-tauri-drag-region`）。
- 深/浅色跟随系统；最小宽度 340px 下不出现横向滚动，设置网格自动降为单列。
- 动画克制：模式切换（rAF 驱动 200ms 窗口尺寸补间）、新变更入场（420ms）、设置抽屉、状态点 pulse；不引入排行榜类整块动画。
- 可访问性：状态变化用 `aria-live="polite"`；图标按钮必须有 `aria-label` 与 `title`；键盘可操作；`aria-pressed` 表达置顶状态。
- 空状态：未配置根时引导添加共享；无事件时显示“暂无变更”，不要堆叠无意义占位。
- 文字对比：正文使用 `--text`，辅助信息最低 `--text-3`（约 42%），不要用低于该值的灰色承载关键信息。

## 7. 性能

- `StatusBar`、`BatchCard` 用 `React.memo`；时间线项用稳定 `key`，避免整表重渲染。
- 批量事件只渲染样本；`huge` 模式只显示汇总卡片。
- 大列表可选用 `useDeferredValue` 或窗口化，但优先保证 reducer 与 DOM 数量有界。
- 事件风暴时不要为每条事件触发 toast/通知；通知默认合并（最多一个窗口一条）。

## 8. 错误与安全

- `ErrorBoundary` 包住主界面，崩溃时显示“重新加载”而不是白屏。
- 路径一律作为文本渲染；禁止 `dangerouslySetInnerHTML`。
- 不直接引入 `@tauri-apps/plugin-shell` 执行命令；文件打开/定位走最小权限的自定义命令。
- 不把后端返回的错误原样拼进 HTML；统一格式化后再展示。

## 8.1 前端新增测试

- reducer：`removed.isDir` 映射、历史恢复顺序与损坏记录跳过、暂停与清空时间线；
- `TimelineToolbar`：类型 / 根筛选、CSV 转义与 BOM；
- `ContextMenu`：扩展名建议的推导与拒绝（无扩展名、含空格）；
- `useScanEvents`：启动失败进入 `failure` 且 `start_scan` 失败回退状态、
  `config` 失败后重试成功、历史恢复、暂停标志同步。

## 9. 测试

- Vitest + React Testing Library；mock `@tauri-apps/api`，组件测试不依赖真实 Tauri。
- reducer 表驱动：added/modified/removed/moved/batch/recovered/status、上限裁剪、未知事件。
- StrictMode 双挂载测试：只 start 一次、只注册一个有效监听、卸载后不再 dispatch。
- SettingsPanel：校验失败提示、保存调用序列、roots 变化触发重启流程。
- 背景：`background.ts` 覆盖归一化（含透明度 / 亮度 / 饱和度与旧记录迁移）/ 损坏数据回退 / 文件类型与大小校验 / data URL / IndexedDB 语义；裁剪纯函数覆盖归一化、比例约束、移动 / 八向缩放 / 拖拽框选、便签 auto 取景换算、localStorage 往返与坏数据回退。`useBackground` 覆盖恢复、自动保存、上传失败、移除回退与存储失败提示，以及 `applyCrop` 的尺寸写入、换图 / 重置联动与裁剪错误提示；`BackgroundBackdrop` 覆盖默认材质不渲染、预设变量、透明度淡出、非法 data URL 拒绝、单 / 双图层结构、大窗 / 便签取景与 `data-mode` 切换；`BackgroundSettings` 覆盖选项、文件选择、5 个滑杆、移除与错误状态、裁剪入口 / 应用失败保持、预览形态切换；`BackgroundCropEditor` 覆盖目标切换、auto / custom、键盘、指针平移 / 缩放 / 框选、重置、应用 / 取消、`onLoad` 尺寸与解码失败。
- TitleBar：置顶/非置顶标签切换、最小化与关闭回调、状态文案。
- 事件契约 fixture 与 Rust 端序列化结果保持一致（可用快照测试防漂移）。
