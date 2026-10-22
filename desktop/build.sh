#!/bin/zsh
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
bundle="$root/build/Claude Workbench.app"
contents="$bundle/Contents"
rm -rf "$bundle"
mkdir -p "$contents/MacOS" "$contents/Resources/app"
cp "$root/desktop/Info.plist" "$contents/Info.plist"
cp -R "$root/server" "$root/public" "$root/package.json" "$contents/Resources/app/"
swiftc -O -parse-as-library -framework AppKit -framework SwiftUI -framework WebKit \
  -module-cache-path /private/tmp/claude-workbench-swift-cache \
  "$root/desktop/ClaudeWorkbench.swift" \
  -o "$contents/MacOS/ClaudeWorkbench"
swiftc -O -framework AppKit -module-cache-path /private/tmp/claude-workbench-swift-cache \
  "$root/desktop/make_icon.swift" -o "$root/build/make_icon"
"$root/build/make_icon" "$contents/Resources/AppIcon.png"
echo "已构建：$bundle"
