# YuE2 原生 ABC 子集的硬约束

校验器：`<yue2-abc-workbench>/scripts/workbench.py digest piece.abc`。只有 `"ok": true` 才算通过。下列每一条都是实测会报错的行为。

## 文件骨架

```
X:1                 ← 必须第一行
T:                  ← 必须存在，且必须为空（不能写标题）
M:4/4
L:1/16
Q:1/4=72
V: Vocal clef=treble name="Vocal Melody" snm="Vocal"
V: Ins clef=treble name="Ins Melody" snm="Inst."
K:Dm
% META title=... ; composer=... ; scale=... ; bars=...
V: Vocal
d2z2z2d2|...|
V: Ins
_B,2F2|...|
...
% MARK slap(拍击) 8.7 9.3 ; mute(闷音) 54.6 ; rit. 57.3
V: Vocal
c2z2|...|
```

- 头部顺序固定 `X: T: M: L: Q: V: V: K:`；两条 `V:` 必须在 `K:` 之前。
- 正文按 `V: Vocal` / `V: Ins` 交替成块，每块 **1–2 小节**，块尾也要有 `|`。

## 报错 → 原因 → 改法

| 报错 | 原因 | 改法 |
|---|---|---|
| `Expected native X:1 and blank T: header` | `T:` 写了标题，或 `X:` 不是 1 | 标题移到 `% META` 注释 |
| `Missing header M:` | 某条 `%` 注释夹在 `T:` 与 `M:` 之间 | 头部只留字段行，注释全部下移到正文 |
| `Dangling section comment without music` | `%` 注释后面没有音乐行，或连续两条注释 | 一条注释紧跟一个 `V:` 块；两条注释合并成一行 |
| `unsupported token at '/2z/2'` | 用了分数时值 `z/2` | `L:1/16` + 整数时值 |
| `unsupported token at '[d_B,2]'` | 用了和弦方括号 | 改成两个声部同一时刻各写一个音 |
| `unsupported chord 'S'` | 用了 `"S"` 之类的引号注释 | 记进 `% MARK`，正文写 `z` |
| `duration 7/2 quarter notes != meter duration 4` | 某小节时值不够/超出（漏了延音、休止写少了） | 数格子：一小节 = 16 个十六分 |

## 时值对照（`L:1/16`）

| 音符 | 数字 | 例 |
|---|---|---|
| 十六分 | 1（省略） | `d` |
| 八分 | 2 | `d2` |
| 附点八分 | 3 | `d3` |
| 四分 | 4 | `d4` |
| 附点四分 | 6 | `d6` |
| 二分 | 8 | `d8` |
| 全音符 | 16 | `d16` |
| 休止 | `z` + 同样数字 | `z2`、`z` |

## 记号注释格式（`% MARK`）

一行内用 ` ; ` 分段，渲染器按段名解析：

```
% MARK extra 59.1:3 ; slap(拍击) 8.7 9.3 9.7 ; mute(闷音) 54.6 ; rit. 57.3 ; 记号位置=小节.第几列(1-8)
```

- `slap` / `mute`：`小节.列号`，列号 = 该小节第几个八分格（1–8）。
- `extra`：`小节.列号:级数[+/-]`，用于三音和弦里多出来的中间音。
- 渲染器只认这三类，其余段忽略，所以可以自由添加说明文字（避免使用 ` ; `）。

## 音高写法

- `1=D 自然小调` 时：`D E F G A _B c` 分别是 1–7；上点用 `d e f g a _b c'`，下点用 `D, E, F, G, A, _B, C`。
- 换调只改 `@key` 与 `@scale` 两行；`@scale` 里写 1–7 级的 ABC 音名（用 `_`/`^` 表示降/升，大小写决定八度）。
- 遇到调外音：token 后加 `#` / `b`，例如 `U4#`、`L7b`。生成器按 `@scale` 算出实际音高并写出正确拼法，渲染器再按字母还原级数与升降号（`U3#` 在 C 调就是 ♯3，`L7b` 是 ♭7）。
