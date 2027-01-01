---
name: jianpu-photo-to-abc
description: 把简谱（数字谱）照片整理成 .abc 曲谱文件，再由这份 ABC 渲染出简谱 HTML/PDF。Transcribe photographed numbered notation (handpan, kalimba, guzheng, dizi, piano melody) into a validated two-voice ABC score, then render numbered notation back from that ABC. Use when the user supplies 简谱/数字谱 photos and asks for .abc、曲谱数字化、简谱重排、把照片变成曲谱, or wants the same piece re-typeset, transposed or corrected.
---

# 简谱照片 → ABC → 简谱

一条单向数据流：**照片 → DSL → .abc → 简谱**。ABC 是唯一真源，简谱必须由 ABC 渲染，不要两处各改一遍。

## 流程

1. 读照片，逐小节写成 DSL 文本（不要直接手写 ABC；手写必然漏拍）。
2. `py -3 scripts/abc_builder.py piece.bars piece.abc`
3. 校验：`py -3 scripts/check_abc.py piece.abc` 必须打印 `ok`。如果工作区里另有 `yue2-abc-workbench` 技能，再用它的 `workbench.py digest` 复核一遍（更严格）；两者都没有时至少自己核总时值 = 小节数 × 拍数。
4. 渲染：`py -3 scripts/render_jianpu.py piece.abc piece_简谱.html --pdf`
5. 把渲染结果与照片**逐系统**比对（附点、十六分对、S/×、末小节和弦），不一致就回改 DSL 重新生成。
6. 交付 `.abc` + 简谱 PDF（+HTML），并列出取舍与不确定处。

脚本用 `py -3`；中文路径在 Windows 控制台显示乱码是编码问题，不影响文件内容。

## 读照片

细节见 `references/reading-jianpu.md`。要点：

- 一行谱 = **2 小节**，`|` 落在行中间；一小节 = **8 个八分格**，两半各 4 格。
- 上下两行数字 = 两个声部（右手/高音在上，左手/低音在下）。同一竖列 = 同时弹击（写成 `U.. /L..`）；同一行并排两个数字 = 两个十六分音符（写成 `A~B`），第二个必须留在第一个所在的那一行。
- 半小节里出现 5 个数字 = 十六分对（双下划线）；3 个 = 四分 + 两个八分（`2 1 1`）；2 个 = 两个四分；1 个 = 二分音符。整小节只有一个数字 = 全音符。
- 数字上方点 = 高八度（`+`），下方点 = 低八度（`-`），右侧点 = 附点（token 前加 `!`）；调外音在 token 后加 `#`/`b`（如 `U4#`）。
- `S`（拍击）、`×`（闷音）没有音高：DSL 直接写 `S` / `x`，生成器把它们记进 `% MARK`，渲染时再画回原位。
- 三音叠置和弦（如末小节 `6/3/6̇`）：中间音写进同一个 token（`U6/L3/L6-`），生成器按音高把最高音给 Vocal、最低音给 Ins、中间音记成 `% MARK extra`。

## DSL 速查

可运行样例：`assets/example-groove.bars`（5 小节，覆盖双声部同击、十六分对、附点、S 拍击、末小节三音和弦）。

```
@title 手碟律动示例   @en Handpan Groove Demo  @composer 示例
@instrument D Kurd 17 音手碟               @key Dm
@meter 4/4           @tempo 76             @scale D E F G A _B c
@rows 上行=右手(Vocal) 下行=左手(Ins)
---
U1+/L6- L3~U1+ S U1+ | U1+/L6- L3 0 U1+    ← 十六分对；S 拍击
!U2+/L5- U2+/L5- 0 U2+ | U6/L4- L4~U6 S U6 ← 附点八分 + 十六分
U6/L3/L6-                                  ← 整小节一个 token = 全音符/和弦长音
```

`@scale` 写的是音阶 1–7 级对应的 ABC 音名（含临时记号、大小写表示八度），换调只改这一行和 `@key`。

## ABC 硬约束

这是 YuE2 原生格式，违反即报错，细节与报错对照见 `references/abc-native-format.md`：

- `X:1` 之后必须是**空的 `T:`**；标题/作者放 `% META` 注释（渲染器从那里读标题）。
- 头部顺序固定 `X: T: M: L: Q: V: V: K:`，`%` 注释不能夹在头部中间。
- `L:1/16`，时值一律整数：十六分 1、八分 2、附点八分 3、四分 4、全音符 16。
- 不支持和弦 `[]`、不支持 `z/2` 这类分数时值、不支持 `"S"` 引号注释；只允许两个声部 `V: Vocal` / `V: Ins`。
- `%` 注释必须紧跟一个音乐行，且不能连续两条；`% META` 放第一个声部块前，`% MARK` 放最后一个声部块前。

## 渲染与排版

- `--per-page`（默认 8 个系统/页）、`--margin`（系统间距像素）、`--pdf`（调用本机 Chrome 无头打印）。
- A4 版面可用高度约 **1032 px**；每页 `.pg` 实际高度必须小于它，否则会溢出成空页。生成后用 `office_pdf` 的 `inspect` 看 `page_count` 是否等于预期页数，不等于就调 `--per-page`/`--margin` 重来。
- 只有单声部的简谱（普通旋律谱）直接全部用 `U` 前缀或不写前缀，Ins 自动全休止且整行省略。

## 交付前自检

- [ ] `digest` 返回 `"ok": true`（或 `scripts/check_abc.py` 打印 `ok`），小节数、时长 = 小节数 × 拍数 × 60/bpm。
- [ ] 每声部音数与照片数字个数一致（S/× 不算音）。
- [ ] 渲染页数与分页方案一致，末页有记号说明。
- [ ] 与照片抽检 ≥3 个系统（含附点小节和末小节）。
- [ ] 交付说明里写清：`T:` 为空的原因、三音和弦中间音的存放方式、任何听不出/看不清的存疑小节。

## 依赖与分发

- 纯 Python 3 标准库，无需安装任何包；PDF 一步需要本机装有 Chrome（找不到时脚本会提示改用浏览器打印，不报错退出）。
- 校验优先用 `scripts/check_abc.py`；若工作区另有 `yue2-abc-workbench` 技能，再用它的 `digest` 复核（覆盖更多原生格式约束）。
- 整个文件夹自带全部内容，不含任何个人路径、密钥或缓存，可以直接压缩发给别人；对方在 **设置 → 插件 → 技能 → 导入** 里导入该文件夹即可（或解压到 `<项目>/.dsh/skills/` 下作为项目技能）。
- 谱面样例随技能分发的是自写的 5 小节律动；真实曲目的转写文件（`.bars`/`.abc`/PDF）属于曲谱内容，留在各自的项目目录里，不要塞进技能包。
