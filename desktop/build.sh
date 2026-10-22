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
iconset="$root/build/AppIcon.iconset"
rm -rf "$iconset"
mkdir -p "$iconset"
sips -z 16 16 "$contents/Resources/AppIcon.png" --out "$iconset/icon_16x16.png" >/dev/null
sips -z 32 32 "$contents/Resources/AppIcon.png" --out "$iconset/icon_16x16@2x.png" >/dev/null
sips -z 32 32 "$contents/Resources/AppIcon.png" --out "$iconset/icon_32x32.png" >/dev/null
sips -z 64 64 "$contents/Resources/AppIcon.png" --out "$iconset/icon_32x32@2x.png" >/dev/null
sips -z 128 128 "$contents/Resources/AppIcon.png" --out "$iconset/icon_128x128.png" >/dev/null
sips -z 256 256 "$contents/Resources/AppIcon.png" --out "$iconset/icon_128x128@2x.png" >/dev/null
sips -z 256 256 "$contents/Resources/AppIcon.png" --out "$iconset/icon_256x256.png" >/dev/null
sips -z 512 512 "$contents/Resources/AppIcon.png" --out "$iconset/icon_256x256@2x.png" >/dev/null
sips -z 512 512 "$contents/Resources/AppIcon.png" --out "$iconset/icon_512x512.png" >/dev/null
sips -z 1024 1024 "$contents/Resources/AppIcon.png" --out "$iconset/icon_512x512@2x.png" >/dev/null
python3 "$root/desktop/make_icns.py" "$iconset" "$contents/Resources/AppIcon.icns"
echo "已构建：$bundle"
