import AppKit

// Only the display model crosses the pipe. The companion cannot read an
// account or approve a reset. Closing the parent pipe closes the status item.
struct Snapshot: Decodable {
    struct Section: Decodable {
        let title: String
        let lines: [String]
        let percent: Double?
        let style: String?
    }
    let status: String
    let sections: [Section]
}

@MainActor
final class Companion: NSObject {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let width: CGFloat = 316

    private func text(_ value: String, title: Bool, color: NSColor) -> NSTextField {
        let label = NSTextField(wrappingLabelWithString: value)
        label.font = .systemFont(ofSize: title ? 13 : 12, weight: title ? .semibold : .regular)
        label.textColor = color
        label.preferredMaxLayoutWidth = width
        label.widthAnchor.constraint(equalToConstant: width).isActive = true
        return label
    }

    private func section(_ data: Snapshot.Section) -> NSMenuItem {
        let stack = NSStackView()
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 5
        stack.edgeInsets = NSEdgeInsets(top: 6, left: 16, bottom: 6, right: 16)
        let accent: NSColor
        switch data.style {
        case "red": accent = .systemRed
        case "yellow": accent = .systemOrange
        default: accent = .controlAccentColor
        }
        stack.addArrangedSubview(text(data.title, title: true,
                                      color: data.style == "red" ? .systemRed : .labelColor))
        if let percent = data.percent {
            let track = NSView(frame: NSRect(x: 0, y: 0, width: width, height: 5))
            track.wantsLayer = true
            track.layer?.backgroundColor = NSColor.secondaryLabelColor.withAlphaComponent(0.2).cgColor
            track.layer?.cornerRadius = 2.5
            track.widthAnchor.constraint(equalToConstant: width).isActive = true
            track.heightAnchor.constraint(equalToConstant: 5).isActive = true
            let fill = NSView(frame: NSRect(x: 0, y: 0, width: width * percent / 100, height: 5))
            fill.wantsLayer = true
            fill.layer?.backgroundColor = accent.cgColor
            fill.layer?.cornerRadius = 2.5
            track.addSubview(fill)
            stack.addArrangedSubview(track)
        }
        for line in data.lines {
            stack.addArrangedSubview(text(line, title: false, color: .secondaryLabelColor))
        }
        stack.setFrameSize(stack.fittingSize)
        let row = NSMenuItem()
        row.view = stack
        return row
    }

    func display(_ data: Snapshot) {
        let menu = NSMenu()
        for block in data.sections {
            menu.addItem(section(block))
            menu.addItem(.separator())
        }
        let refresh = menu.addItem(withTitle: "Refresh Now", action: #selector(requestReport), keyEquivalent: "r")
        refresh.target = self
        menu.addItem(withTitle: "Quit CodexResets", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
            .target = NSApp
        item.button?.title = data.status
        item.button?.toolTip = data.sections.first?.title
        item.menu = menu
    }

    @objc func requestReport() {
        FileHandle.standardOutput.write(Data("refresh\n".utf8))
    }
}

let application = NSApplication.shared
application.setActivationPolicy(.accessory)
DispatchQueue.main.async {
    let companion = Companion()
    companion.display(Snapshot(status: "Codex…", sections: [
        .init(title: "CodexResets", lines: ["Checking limits…"], percent: nil, style: nil)
    ]))
    DispatchQueue.global(qos: .utility).async {
        while let line = readLine() {
            guard let snapshot = try? JSONDecoder().decode(Snapshot.self, from: Data(line.utf8)) else { continue }
            DispatchQueue.main.async { companion.display(snapshot) }
        }
        DispatchQueue.main.async { NSApp.terminate(nil) }
    }
    companion.requestReport()
}
application.run()
