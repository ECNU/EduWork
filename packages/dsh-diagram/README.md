# 画图（draw.io）

[English](README_EN.md)

EduWork 的画图插件：在右侧栏离线打开和编辑 `.drawio` 文件，Agent 可以读写、检查和导出同一份图。基于 [civilization-os/dsh-drawio](https://github.com/civilization-os/dsh-drawio) 0.4.6 修改。

## 能做什么

- **离线画板**：在文件工作台打开任意 `.drawio` 文件即进入 draw.io 画板，不连接 diagrams.net。Agent 改了文件，画板没有未保存的修改时几秒内自动载入；画板保存时发现文件已被改过，不覆盖，提示冲突，由用户选择保留自己的修改或载入新版本。切到别的标签再回来，画板和未保存的修改都还在。
- **Agent 工具**：
  - `diagram_inspect`：把图读成页面、节点、连线和坐标；
  - `diagram_edit`：按 id 批量增删改节点、连线和页面；
  - `diagram_write`：写入完整的 draw.io XML；
  - 这两个工具写入前，会给没有自己折点的正交连线自动走线，绕开其他图形，图形不动；
  - `diagram_check`：按 draw.io 实际画出的样子检查一页：图形重叠、文字超出图形或压住别的东西、连线穿过图形或文字、连线重合、超出容器，以及按用途排版后字号够不够；能看图的模型还会收到预览图；
  - `diagram_export`：把一页导出到工作区，PNG（默认 2 倍）、SVG 或 PDF。
- **按用途的尺寸要求**：16:9 幻灯片、Word 文档正文（版心 160 mm）、论文单栏（85 mm）和双栏（180 mm），`diagram_check` 按目标宽度缩放后检查最小字号，Skill 里写明各用途的画布大小和字号。
- **导出给 Word 和 PPT**：插进 Word、PPT 用 PNG。draw.io 的 SVG 把文字写成 HTML，Word 等软件显示不出来；LaTeX 用 PDF。PNG 和 SVG 里嵌着源数据，以后还能用 draw.io 打开编辑。

检查、导出，以及写入或修改带连线的页（要走线）时，在后台浏览器里运行随包的 draw.io；只改没有连线的页、查看图不需要浏览器。设置了环境变量 `DSH_MEDIA_BROWSER` 就只用它指定的 Chromium，启动不了时报错并写明原因，不换用别的浏览器；没设置时依次试已安装的 Chrome、Edge 和 Playwright 自带的 Chromium。文字用这台电脑上的字体画，检查也按画出来的大小量；Linux 上要先装中文字体（如 `fonts-noto-cjk`），否则中文会画成方框。

## 安装

在 DSH 0.3.0-rc.4 的 Web 配置中可单独安装画图插件。

```sh
dsh plugin --profile web add @eduwork/dsh-diagram
```

如果你的 EduWork 已随包提供画图插件，可直接在插件列表中启用，无需重复安装。源码构建和检查见[公共插件维护说明](https://github.com/ECNU/EduWork/blob/main/docs/PACKAGES.md)。

## 来源与许可

Apache-2.0。在 civilization-os/dsh-drawio 0.4.6 的基础上修改，改动见 [NOTICE](NOTICE)。随包的 draw.io 31.4.5 在构建时从官方 draw.war 按哈希取出，其中走线用的 libavoid-js 是 LGPL-2.1，许可和来源见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
