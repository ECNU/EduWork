# 使用 conda-forge 安装 SageMath 10.9（提示词模板）

请先判断用户当前操作系统，再选择对应流程。Windows、macOS、Linux 不要混用命令。Windows 的 SageMath 安装流程基于 WSL 中的 Linux 环境；不要使用 Windows 原生 conda，也不要推荐 Anaconda。每一步执行后都要报告结果；如果出现错误，先分析原因，不要直接删除环境或重装系统级组件。不要运行危险删除命令，例如 `rm -rf`，除非用户明确确认。

## 1. 判断操作系统

- Windows：进入“Windows 安装流程”。
- macOS：进入“macOS / Linux 安装流程”。
- Linux：进入“macOS / Linux 安装流程”。

## 2. Windows 安装流程（WSL）

Windows 上只在 WSL 的 Linux 环境中安装 SageMath。不要使用 Windows 原生 conda，不要在 PowerShell / CMD 里创建 Windows conda 环境。

在 PowerShell 中检查是否安装 WSL：

```powershell
wsl --status
wsl -l -v
```

如果提示无法识别 `wsl`，或系统显示 WSL 未安装，向用户说明：

```text
当前 Windows 流程需要先安装 WSL。请先按照 Microsoft 官方说明自行安装 WSL，完成后重新打开 PowerShell，再运行 wsl --status 检查。
```

如果 `wsl -l -v` 没有可用的 Linux 发行版，提示用户先按照 Microsoft 官方说明安装 WSL Linux 发行版。若已有可用发行版，打开对应 WSL 终端，或在 PowerShell 中进入默认 WSL 环境：

```powershell
wsl
```

后续命令都在 WSL 终端中执行。

### 2.1 确认当前环境是 WSL

```bash
uname -a
pwd
```

确认输出是 Linux / WSL 环境，当前路径在 Linux 用户目录下，例如 `/home/<user>`。不要在 `/mnt/c/...` 下安装 conda 环境。

### 2.2 检查 WSL 中是否已有 conda

```bash
conda --version
which conda
```

如果 `conda --version` 不可用，或 `which conda` 指向 `/mnt/c/...`，说明不能使用当前 conda。此时在 WSL 用户目录安装 Linux 版 Miniconda。

如果 `which conda` 指向 WSL 用户目录，例如 `/home/<user>/miniconda3/bin/conda`，可以继续使用该 conda。

### 2.3 如果没有可用 conda，安装 Linux 版 Miniconda

先判断 WSL 架构：

```bash
uname -m
```

Linux x86_64 使用：

```bash
curl -L -o ~/miniconda.sh https://repo.anaconda.com/miniconda/Miniconda3-latest-Linux-x86_64.sh
bash ~/miniconda.sh -b -p "$HOME/miniconda3"
"$HOME/miniconda3/bin/conda" init bash
```

Linux aarch64 / arm64 使用：

```bash
curl -L -o ~/miniconda.sh https://repo.anaconda.com/miniconda/Miniconda3-latest-Linux-aarch64.sh
bash ~/miniconda.sh -b -p "$HOME/miniconda3"
"$HOME/miniconda3/bin/conda" init bash
```

关闭并重新打开 WSL 终端，或执行：

```bash
source ~/.bashrc
```

然后验证：

```bash
conda --version
which conda
```

确认 `which conda` 不指向 `/mnt/c/...`。

### 2.4 配置 conda-forge 源（strict 优先级）

```bash
conda config --add channels conda-forge
conda config --set channel_priority strict
conda config --set show_channel_urls true
```

如果网络较慢，先询问用户是否要配置清华 conda 镜像，不要直接改镜像。

### 2.5 创建环境并安装 SageMath 10.9

```bash
conda create -n sagemath-env python=3.12 -y
conda activate sagemath-env
conda install -c conda-forge sage=10.9 -y
```

如果执行环境无法保持 `conda activate` 状态，可以使用：

```bash
conda install -n sagemath-env -c conda-forge sage=10.9 -y
```

### 2.6 验证 SageMath 是否可用

优先使用不依赖 shell 激活状态的验证方式：

```bash
conda run -n sagemath-env sage --version
conda run -n sagemath-env python -c "from sage.all import *; print(factor(2024))"
```

若第二条失败，可改用：

```bash
conda run -n sagemath-env python -c "from sageall import *; print(factor(2024))"
```

如果验证通过，后续在 WSL 中使用：

```bash
conda activate sagemath-env
```

然后再运行 `sage`、Python 脚本，或从 WSL 中运行 skill 的 WSL runner：

```bash
python3 scripts/sagemath_runner_wsl.py /path/to/script.py
```

## 3. macOS / Linux 安装流程

### 3.1 先检查是否安装 conda

```bash
conda --version
```

若提示 `command not found` 或无法识别 `conda`，先安装 Miniconda。若能正常显示版本号，直接跳到“配置 conda-forge 源”。

### 3.2 如果没有 conda，安装 Miniconda

先确认用户的系统和 CPU 架构：

```bash
uname -s
uname -m
```

使用 Miniconda 官方安装器：

```text
https://repo.anaconda.com/miniconda/
```

#### macOS

Apple Silicon（`arm64`）使用：

```bash
curl -L -o ~/miniconda.sh https://repo.anaconda.com/miniconda/Miniconda3-latest-MacOSX-arm64.sh
bash ~/miniconda.sh -b -p "$HOME/miniconda3"
"$HOME/miniconda3/bin/conda" init zsh
```

Intel Mac（`x86_64`）使用：

```bash
curl -L -o ~/miniconda.sh https://repo.anaconda.com/miniconda/Miniconda3-latest-MacOSX-x86_64.sh
bash ~/miniconda.sh -b -p "$HOME/miniconda3"
"$HOME/miniconda3/bin/conda" init zsh
```

关闭并重新打开终端，或执行：

```bash
source ~/.zshrc
```

然后验证：

```bash
conda --version
```

#### Linux

Linux x86_64 使用：

```bash
curl -L -o ~/miniconda.sh https://repo.anaconda.com/miniconda/Miniconda3-latest-Linux-x86_64.sh
bash ~/miniconda.sh -b -p "$HOME/miniconda3"
"$HOME/miniconda3/bin/conda" init bash
```

Linux aarch64 / arm64 使用：

```bash
curl -L -o ~/miniconda.sh https://repo.anaconda.com/miniconda/Miniconda3-latest-Linux-aarch64.sh
bash ~/miniconda.sh -b -p "$HOME/miniconda3"
"$HOME/miniconda3/bin/conda" init bash
```

关闭并重新打开终端，或执行：

```bash
source ~/.bashrc
```

然后验证：

```bash
conda --version
```

若用户使用 zsh，把上面的 `conda init bash` 改成：

```bash
"$HOME/miniconda3/bin/conda" init zsh
```

并重新打开终端，或执行：

```bash
source ~/.zshrc
```

### 3.3 配置 conda-forge 源（建议 strict 优先级）

```bash
conda config --add channels conda-forge
conda config --set channel_priority strict
conda config --set show_channel_urls true
```

### 3.4 配置清华镜像（适配国内网络）

参考：<https://mirrors.tuna.tsinghua.edu.cn/help/anaconda/>

建议写入（或覆盖）用户目录下的 `.condarc`：

```text
~/.condarc
```

推荐配置：

```yaml
channels:
  - conda-forge
  - defaults
show_channel_urls: true
default_channels:
  - https://mirrors.tuna.tsinghua.edu.cn/anaconda/pkgs/main
  - https://mirrors.tuna.tsinghua.edu.cn/anaconda/pkgs/r
  - https://mirrors.tuna.tsinghua.edu.cn/anaconda/pkgs/msys2
custom_channels:
  conda-forge: https://mirrors.tuna.tsinghua.edu.cn/anaconda/cloud
```

刷新索引缓存：

```bash
conda clean -i
```

### 3.5 创建 conda 环境并安装 SageMath 10.9

```bash
conda create -n sagemath-env python=3.12 -y
conda activate sagemath-env
conda install -c conda-forge sage=10.9 -y
```

### 3.6 验证 SageMath 是否可用

```bash
sage --version
python -c "from sage.all import *; print(factor(2024))"
```

若第二条失败，可改用：

```bash
python -c "from sageall import *; print(factor(2024))"
```

### 3.7 常见问题排查

- macOS Apple Silicon（M1/M2/M3/M4）：使用 Miniconda `MacOSX-arm64` 安装器。
- macOS Intel：使用 Miniconda `MacOSX-x86_64` 安装器。
- Linux x86_64：使用 Miniconda `Linux-x86_64` 安装器。
- Linux aarch64 / arm64：使用 Miniconda `Linux-aarch64` 安装器。
- 若 shell 未加载 conda，重新执行对应的 `conda init`，然后重开终端。
- 若网络慢，优先确认 `.condarc` 已正确应用清华镜像。

## 4. 给用户的收尾提示

环境创建完成后，后续所有 SageMath 相关命令都先执行：

```bash
conda activate sagemath-env
```

然后再运行 `sage` 或 Python 脚本。
