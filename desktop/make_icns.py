import struct
import sys
from pathlib import Path


def main():
    if len(sys.argv) != 3:
        raise SystemExit("Usage: make_icns.py <iconset> <output.icns>")

    iconset = Path(sys.argv[1])
    output = Path(sys.argv[2])
    representations = [
        ("icp4", "icon_16x16.png"),
        ("icp5", "icon_32x32.png"),
        ("icp6", "icon_32x32@2x.png"),
        ("ic07", "icon_128x128.png"),
        ("ic08", "icon_256x256.png"),
        ("ic09", "icon_512x512.png"),
        ("ic10", "icon_512x512@2x.png"),
    ]
    chunks = []
    for chunk_type, filename in representations:
        image = (iconset / filename).read_bytes()
        if not image.startswith(b"\x89PNG\r\n\x1a\n"):
            raise ValueError(f"Not a PNG icon: {filename}")
        chunks.append(chunk_type.encode("ascii") + struct.pack(">I", len(image) + 8) + image)

    payload = b"".join(chunks)
    output.write_bytes(b"icns" + struct.pack(">I", len(payload) + 8) + payload)


if __name__ == "__main__":
    main()
