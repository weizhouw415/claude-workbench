import AppKit

guard CommandLine.arguments.count == 2 else { fatalError("Usage: make_icon <output.png>") }
let size = 1024
guard let bitmap = NSBitmapImageRep(
    bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size,
    bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
    isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
), let context = NSGraphicsContext(bitmapImageRep: bitmap) else { fatalError("Cannot create bitmap") }

NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = context
let bounds = NSRect(x: 0, y: 0, width: size, height: size)
NSColor.clear.setFill()
bounds.fill()
let background = NSBezierPath(roundedRect: bounds.insetBy(dx: 44, dy: 44), xRadius: 210, yRadius: 210)
NSGradient(starting: NSColor(calibratedRed: 0.24, green: 0.25, blue: 0.22, alpha: 1),
           ending: NSColor(calibratedRed: 0.10, green: 0.11, blue: 0.10, alpha: 1))!
    .draw(in: background, angle: -45)
NSColor(calibratedRed: 0.67, green: 0.61, blue: 0.48, alpha: 1).setStroke()
background.lineWidth = 14
background.stroke()

let mark = "✳" as NSString
let font = NSFont.systemFont(ofSize: 605, weight: .ultraLight)
let attributes: [NSAttributedString.Key: Any] = [
    .font: font,
    .foregroundColor: NSColor(calibratedRed: 0.88, green: 0.83, blue: 0.70, alpha: 1)
]
let textSize = mark.size(withAttributes: attributes)
mark.draw(at: NSPoint(x: (CGFloat(size) - textSize.width) / 2,
                      y: (CGFloat(size) - textSize.height) / 2 + 12), withAttributes: attributes)
context.flushGraphics()
NSGraphicsContext.restoreGraphicsState()

guard let png = bitmap.representation(using: .png, properties: [:]) else { fatalError("Cannot encode PNG") }
try png.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
