#!/bin/zsh
cd "$(dirname "$0")" || exit 1
app="/Applications/Claude Workbench.app"
if [[ ! -d "$app" ]]; then
  echo "未找到已安装的 Claude Workbench.app，请先构建并将应用放入 /Applications。"
  read -r '?按回车退出...'
  exit 1
fi
open "$app"
