#!/bin/zsh
cd "$(dirname "$0")" || exit 1
app="$(pwd)/build/Claude Workbench.app"
if [[ ! -d "$app" ]]; then
  if ! desktop/build.sh; then
    echo "桌面应用构建失败。请确认已安装 Xcode 命令行工具。"
    read -r '?按回车退出...'
    exit 1
  fi
fi
open "$app"
