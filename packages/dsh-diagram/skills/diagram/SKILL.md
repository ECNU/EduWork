---
name: diagram
description: 读取、创建和语义化编辑 Draw.io 架构图、流程图、网络拓扑等，按用途（幻灯片、Word 文档、论文单栏或双栏）检查版面和字号，导出 PNG、SVG、PDF，协同原生离线画板。数据图（折线、柱状、散点）不用这个技能。
---

# Draw.io 画板与图表协同指南

`@eduwork/dsh-diagram` 插件（基于 civilization-os 的 `dsh-drawio`）为 DeepSeek Harness (DSH) 提供 100% 本地离线的 Draw.io 画板，并向 Agent 注册结构化图表编辑、检查和导出工具。

当用户询问 Draw.io 功能或需要绘制图表时，直接说明支持的画板功能与工具，无需探测工作区无关文件。

**`.drawio` 文件只用下面的工具读写**：新建或整张重画用 `diagram_write`，修改用 `diagram_edit`，查看用 `diagram_inspect`。它们会校验文件、自动走线；用通用的写文件、编辑工具或命令行（Python、sed 等）直接改 XML，不会走线，也不校验。要做的修改这些工具做不到时，告诉用户，不要绕过去改 XML。

**改已有文件前先读**：`diagram_edit` 和覆盖已有文件的 `diagram_write`，都要求文件在本次对话里用 `diagram_inspect` 读过（或用 `diagram_edit`、`diagram_write` 写过），并且之后没再变过（用户在画板里保存过就算变了），否则不写入，提示先用 `diagram_inspect` 读。读和改不要放在同一批调用里：同一批里读到的变化，改的时候还没看到，不算读过。读到的和你写入的不一样的地方是用户改的，整张重画时也要保留。

## 核心模型工具

### 1. `diagram_inspect`
- **功能**：将现有 `.drawio` 文件解析为结构化的页面、节点、连线、文本内容及几何坐标。
- **最佳实践**：修改已有图表前必须先调用 `diagram_inspect`，获取已有 cell ID、父子层级关系及连线端点。
- **字段**：返回的 `plainText` 是已去除 HTML 格式的纯净标签；`children` 标识该容器节点包含的子节点 ID；连线的 `points` 是它的折点（自动走线算出来的也在这里），`labelOffset` 是线上文字从默认位置挪开的距离（px，向右、向下为正）。
- 仅在需要查看原始底层 XML 属性时设置 `include_xml: true`。

### 2. `diagram_edit`
- **功能**：对现有 `.drawio` 文件应用批量语义化增量修改，支持多页面管理。
- **支持的批量操作类型**：
  - `add_node`：新增节点。属性：`id`, `label`, `style`, `parent`, `x`, `y`, `width`, `height`。
  - `add_edge`：新增连线。属性：`id`, `source`, `target`, `label`, `style`, `parent`。
  - `update`：更新已有节点或连线属性。
    - 推荐使用 `stylePatch: { fillColor: '#dae8fc', strokeColor: '#6c8ebf' }` 局部增量修改颜色或边框，避免冲掉节点的已有样式（如圆角、对齐等）。
    - 图形：整体更新 `label`、`style`、`x`、`y`、`width`、`height`。
    - 连线：更新 `label`、`style`、`source`、`target`（把线改接到别的图形）；`labelOffset: { x, y }` 挪动线上的文字（`{ x: 0, y: 0 }` 放回默认位置）；`points: [{ x, y }, …]` 给它自己的折点，之后不再自动走线；`points: []` 去掉折点并交回自动走线（设 `libavoidRouting=1`，曲线和直线也一样）。连线没有 `x`、`y`、`width`、`height`。
  - `delete`：安全删除节点，并自动级联清理连接到该节点的孤立连线。
  - `add_page`：在当前文档中新增图表页面。属性：`id`, `name`（如 `部署拓扑`、`时序交互`）。
  - `rename_page`：重命名页面。属性：`page` (索引或ID), `name`。
  - `delete_page`：删除指定页面。属性：`page`。
- **规范**：节点 ID 应具备稳定且语义化的英文标识（例如 `client`, `api_gateway`, `auth_service`, `db_cluster`），严禁使用易冲突的纯数字 ID。
- **局部修改只动必须动的**：用户可能在画板里改过图。和你写入的不一样的地方（位置、大小、折点、样式）都当作用户改的，不是你弄坏的；用户没要求就不要改回去，也不为了对齐重新摆放。新节点放进空位；要腾地方时，只把后面的节点沿流程方向平移（竖排的流程只改 `y`），不改它们的另一个坐标。

### 3. `diagram_write`
- **功能**：校验并写入完整的 Draw.io `mxfile` 或 `mxGraphModel` XML 文档。
- 自动格式化为未压缩的规范 XML，便于后续 AI 审查与 Git diff 跟踪。
- **建议**：从零构建新图表时首选 `diagram_write`；对现有图表进行局部修改或扩展时首选 `diagram_edit`。
- **自动走线**：`diagram_write` 和 `diagram_edit` 写入前，会给两端都连着图形、没有自己折点的正交连线（`edgeStyle=orthogonalEdgeStyle`）重新走线，绕开其他图形，图形位置不动。走过线的连线带 `libavoidRouting=1`，用户在画板里拖动图形时会跟着重新走线；自己写了折点（`<Array as="points">`）的线、曲线和直线保持原样，要让它们也自动走线，用 `stylePatch` 设 `libavoidRouting: '1'`。端点图形的文字在外侧（如图标下方）时，写入时的走线不从有文字的那一边出入。一条线进、一条线出同一个图形，走线后挤在它的同一边时，写入时会让出去的那条换一边重走；检查仍报两条线重合时，照提示给的出口或入口改，不要自己算折点。

### 4. `diagram_check`
- **功能**：按 draw.io 实际画出来的样子检查一页：图形重叠、文字超出图形、文字压住别的图形或文字、连线穿过图形或文字、两条线重合、超出容器，以及按用途缩放后最小字号够不够。能看图的模型还会收到一张预览图。
- **用法**：每次 `diagram_write` 或 `diagram_edit` 之后都检查一次，`purpose` 见下文“按用途的尺寸要求”。有问题就用 `diagram_edit` 对症修改，再检查，直到没有问题；有意叠放的（如一摞图标表示多台设备）可以保留，在回复里说明。
- **自查就用它**：预览图就是导出的样子，不要为了查看再导出图片、裁图或用命令行分析像素，导出用户要的图片后也不用再打开看；看不了图片的模型以检查结果为准。要求是否做到（加了哪一步、连线颜色和虚线）用 `diagram_inspect` 核对节点、连线和样式。检查没有问题、核对无误就完成了。

### 5. `diagram_export`
- **功能**：把一页导出到工作区：`png`（默认 2 倍）、`svg` 或 `pdf`，默认和 `.drawio` 同名。PNG 和 SVG 里嵌着这一页的源数据，用 draw.io 打开还能继续编辑。
- **选格式**：插进 Word、PPT 用 PNG；SVG 的文字是 HTML（foreignObject），Word 等软件显示不出来，只用于网页；LaTeX 用 PDF。
- PNG 是白底；图自己设了背景色（`mxGraphModel` 的 `background`）就用那个颜色。
- 检查和导出都按图的内容裁切，页面大小（`pageWidth`、`pageHeight`）不影响结果，不用改。

## 按用途的尺寸要求

先定图的用途：用户说了做课件、写文档、投论文就按它定；没说就从对话推断；推断不了用 `free`。`diagram_check` 先把整张图缩到目标宽度；图太高时再整体缩小，直到高度不超过允许的范围（幻灯片 190.5 mm；Word 文档和论文是宽度的 1.5 倍，最多一页 247 mm），然后检查最小字号；导出的图四周各留 10 px 白边，缩放按留白后的大小算。所以图偏高本身不算问题，缩完字号还够就通过；不够时检查会报，照它给的改法改。draw.io 里 1 px 按 1/96 英寸算。

| purpose | 用在哪 | 画的时候 |
| --- | --- | --- |
| `slide` | 16:9 幻灯片 | 画布宽不超过 1280 px、高不超过 720 px，所有文字至少 20 px，节点和间距相应放大；内容多时分组排列，不要缩小文字。 |
| `document` | Word 文档（A4 版心宽 160 mm） | 总宽不超过 700 px，文字统一 12 px（缩到版心宽度后约 7.6 pt）。 |
| `paper-single` | 论文单栏（85 mm） | 总宽不超过 460 px，文字统一 12 px（缩到栏宽后约 6 pt）。 |
| `paper-double` | 论文跨双栏（180 mm） | 总宽不超过 1000 px，文字统一 12 px。 |
| `free` | 不限 | 只查版面，不查字号。 |

- 字号太小时，把并排的框改成上下排、合并或删掉次要的框、缩短文字，不要把字改小；检查说图太高时，把上下排的部分改成横排，或拆成并排的几列。局部修改后检查通过，就不要为了宽高比重新排版。
- 图标下方的文字（`verticalLabelPosition=bottom`）不要加 `whiteSpace=wrap`，否则会按图标宽度折成几行。

---

## 架构图排版与设计规范

为了保证大模型生成的图表整洁、专业、无重叠，请遵循以下工业级排版规范：

### 1. 坐标与网格系统
- **基准网格**：Draw.io 默认 `gridSize=10`，所有坐标 `x`, `y`, `width`, `height` 请取 10 的整数倍。
- **标准节点尺寸**：
  - 常规服务/模块：`width: 140, height: 60`
  - 数据库/存储：`width: 120, height: 70`
  - 外部系统/客户端：`width: 130, height: 50`
  - 分组容器（Group/VPC）：根据内部节点数量自适应（如 `width: 600, height: 320`）
- **间距推荐**：
  - 横向流式布局：节点水平间距保持在 `80px ~ 120px`（如 `x1=40, x2=240, x3=440`）；
  - 纵向分层架构：分层垂直间距保持在 `90px ~ 130px`（如 Layer 1: `y=40`，Layer 2: `y=160`，Layer 3: `y=280`）。

### 2. 经典高质感现代配色方案（Flat Palette）

| 分类/层级 | 填充色 `fillColor` | 边框色 `strokeColor` | 字体色 `fontColor` | 推荐使用场景 |
| :--- | :--- | :--- | :--- | :--- |
| **接入/网关** | `#dae8fc` (浅蓝) | `#6c8ebf` (深蓝) | `#000000` | Client, Nginx, API Gateway, CDN |
| **业务服务** | `#d5e8d4` (浅绿) | `#82b366` (深绿) | `#000000` | OrderService, UserService, K8s Pods |
| **存储/数据库** | `#ffe6cc` (暖橙) | `#d79b00` (深橙) | `#000000` | MySQL, Redis, MongoDB, S3 |
| **异步队列/通信** | `#e1d5e7` (浅紫) | `#9673a6` (深紫) | `#000000` | Kafka, RabbitMQ, EventBus |
| **告警/高风险** | `#f8cecc` (浅红) | `#b85450` (深红) | `#000000` | ErrorHandler, DeadLetter, Alert |
| **容器/分组边框** | `#f5f5f5` (极浅灰) | `#cccccc` (浅灰) | `#333333` | VPC, Kubernetes Cluster, Subnet |

### 3. 连线样式（Edge Styles）
- 统一使用正交折线：`edgeStyle=orthogonalEdgeStyle;rounded=0;orthogonalLoop=1;jettySize=auto;html=1;`，不写折点，交给自动走线。
- 若要强调特定流向，可增加线宽 `strokeWidth=2;`，异步/订阅连线推荐增加虚线 `dashed=1;`。
- 退回、重新提交这类往回走的线，draw.io 默认会沿着主线画回去，和主线重合：用 `stylePatch` 给它设出口和入口，让它从图形的另一边绕回（例如从上边出 `exitX: 0.5, exitY: 0`，从右边进 `entryX: 1, entryY: 0.5`）。
- 线上的文字压住了图形：用 `update` 给这条线设检查结果里给出的 `labelOffset`，不要改折点。

---

## 离线画板协同与导出

- **右侧栏实时双向协同**：
  - 用户在 DSH 中打开任何 `.drawio` 文件即可在右侧栏全功能画板中直观交互；
  - 模型调用 `diagram_edit` 或 `diagram_write` 保存后，画板会自动轻量检测版本变化并同步刷新，且不会中断用户正在进行的画布拖拽。
- **画板里的导出（用户操作）**：
  - 画板右上角内置纯本地导出面板，支持导出为 **PNG (2x 超清)**、**SVG (矢量无损)** 和 **XML-PNG (双模可编辑图)**；
  - SVG 可一键**保存到工作区**（自动生成同名图片），各格式都可**写入系统剪贴板**或**下载到本地磁盘**。
- **Agent 导出**用 `diagram_export`，PNG、SVG、PDF 都直接存进工作区。导出 PNG 后可以在回复里用 `![说明](<路径.png>)` 展示。
