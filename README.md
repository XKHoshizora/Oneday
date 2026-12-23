<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/readme/hero-dark.svg">
    <img src="./docs/readme/hero-light.svg" width="100%" alt="有朝 Oneday, a native iOS proxy client. Beside the paper-boat app icon, the home-screen verse reads: 直到有一天 / 愿你不再需要连接。/ 在那之前，让连接简单一点。">
  </picture>
</p>

<p align="center">
  <strong>愿有朝一日，你不再需要这个 App。</strong><br>
  For a future where this app is no longer needed.<br>
  いつか、このアプリが必要なくなる日を願って。
</p>

<p align="center">
  <a href="https://github.com/sponsors/XKHoshizora">
    <img src="./docs/readme/sponsor.svg" width="248" height="48" alt="Sponsor Oneday on GitHub · 支持有朝">
  </a><br>
  <sub>支持有朝 · Help keep TestFlight builds signed and development going.</sub>
</p>

<p align="center">
  <a href="#what-it-does">Features</a> ·
  <a href="docs/ONEDAY-IOS.md">Build guide</a> ·
  <a href="#support-oneday">Support Oneday</a> ·
  <a href="docs/ONEDAY-UPSTREAM.md">Upstream and attribution</a> ·
  <a href="docs/ONEDAY-ICON.md">App icon</a> ·
  <a href="LICENSE">GPL-3.0</a>
</p>

> [!NOTE]
> Oneday is a personal prototype. Builds go to TestFlight internal testing only; it is not on the App Store.

<p align="center">
  <img src="./docs/readme/screenshots/home.png" width="30%" alt="Home screen in light mode after 测速: the vertical verse, the connect button, 节点可用 · 48 ms for the selected node, and each node's latency or 超时 in the list.">
  &nbsp;
  <img src="./docs/readme/screenshots/connected.png" width="30%" alt="Connected in dark mode: the lit button, live download and upload speed, 智能分流 with the node and connected time, and the selected node's latency.">
  &nbsp;
  <img src="./docs/readme/screenshots/nodes.png" width="30%" alt="A node that fails its check: 节点无响应 · REALITY 认证失败 with the steps 解析 ✓ 连接 ✓ 认证 ✗ 请求 – and a hint, above the node list showing each node's result.">
</p>

<p align="center"><sub>Screenshots use sample nodes.</sub></p>

## What it does

- **Subscriptions.** Import a Clash/Mihomo subscription over HTTPS or from a local YAML file. Each one becomes its own group of nodes and refreshes on its own.
- **Node links.** Paste `vless://` (TLS or REALITY, over TCP, WebSocket, gRPC, HTTP/2 or XHTTP) and `hysteria2://` links, one or several at a time, including the ones Shadowrocket shares, or scan their QR codes with the camera or from a photo. They collect in the 「独立节点」 (independent nodes) group, and a pasted link whose name is already listed replaces that node.
- **Node checks.** 「测速」 tests every node, connected or not, and tapping a node while disconnected tests that one. Each row shows its latency or a short reason, and the home screen shows the selected node's result. Once connected, the VPN checks the selected node itself, and again when the network changes. A failure names the stage it reached (resolve, connect, authenticate, request) with a hint that fits the protocol: for Hysteria2, the port or UDP, the password, or the certificate fingerprint.
- **Your order.** Hold a node and drag it to reorder it within its group. The row lifts as a card with haptic feedback when it is ready to move, and the order is kept when a subscription updates. Reordering waits until you disconnect.
- **Tidy up.** Swipe left to delete a single link node or a whole group, or clear every node from the bottom of the list. Deleting waits until you disconnect.
- **Split routing.** Mainland China sites and IP addresses connect directly, local networks stay direct, including router pages and names such as `nas.lan`, and everything else goes through the selected node. DNS is split the same way. Add exceptions by domain, domain suffix or IPv4/IPv6 range to send something direct or through the node; the more specific exception wins, and changes apply to a running connection right away.
- **One switch.** Choose a node and connect. A Packet Tunnel extension runs mihomo with that node. While connected, the app shows live download and upload speed and how long you've been connected.
- **Drop protection.** 「断线保护」 on the 「分流」 page decides what happens when the VPN drops by accident. 「关闭」, the default, leaves it off. 「自动」 reconnects, and lets traffic go direct if the VPN is not back within 30 seconds. 「严格」 reconnects and holds traffic back until it is. Disconnecting works as always, in the app, in Settings or in Control Center. iOS still lets traffic go direct for a few seconds during an app update, and after a restart until the iPhone is unlocked.
- **Follows the system.** The interface switches between light and dark with iOS.
- **Stays on the device.** Subscription URLs, credentials and runtime configuration are kept in the app's App Group storage. Subscriptions are fetched directly, without a third-party conversion service, and a subscription can't redirect the app to local or private network addresses.

## Support Oneday

Oneday is free and open source. Sponsorships pay the yearly Apple Developer Program fee that keeps TestFlight builds signed and coming, and the time that goes into keeping the project running.

**[Become a monthly sponsor](https://github.com/sponsors/XKHoshizora?frequency=recurring)** · **[Make a one-time contribution](https://github.com/sponsors/XKHoshizora?frequency=one-time)**

欢迎通过 GitHub Sponsors 支持有朝，帮助项目持续开发与维护。

## How it fits together

| Part | Path | Role |
| --- | --- | --- |
| Interface | [`mobile/`](mobile) | React UI in a WKWebView: import, parse, group and choose nodes |
| Host app | [`ios/App`](ios/App) | Swift host: fetches subscriptions, saves the profile, tests nodes before connecting, starts the tunnel |
| Tunnel | [`ios/PacketTunnel`](ios/PacketTunnel) | Network Extension that runs the mihomo core, checks nodes while connected and reports traffic |
| Desktop base | [`src/`](src), [`src-tauri/`](src-tauri) | Clash Verge Rev v2.5.8, kept with its history |

## Build

You need macOS, Xcode 27 or newer, Node.js, pnpm 12 and XcodeGen. From the repository root:

```bash
bash scripts/ios-prepare.sh
```

This downloads the pinned, checksum-verified mihomo SDK, builds the interface and generates the Xcode project. For a device build, copy `ios/Signing.example.xcconfig` to `ios/Signing.local.xcconfig`, enter your Team ID, and build the `Oneday` scheme in Xcode.

The simulator covers the interface and subscription handling; VPN traffic needs a signed iPhone. Simulator commands, tests and signing details are in the [build guide](docs/ONEDAY-IOS.md).

## Current limits

- Routing is fixed to China direct, everything else through the selected node, plus your exceptions. Rules, policy groups and scripts from subscriptions are not imported.
- The China domain and IP lists ship with the app ([sources and update steps](docs/ONEDAY-IOS.md#routing-data)) and are refreshed with app updates, not downloaded by the app.
- Subscriptions that only reference proxy providers, without an inline `proxies` list, are not supported yet, and neither are subscriptions served as a base64 list of node links.
- Node links are limited to `vless://` and `hysteria2://` (`hy2://`) for now; other link types in a paste are skipped with a notice.

## Built on Clash Verge Rev

Oneday is a fork of [Clash Verge Rev](https://github.com/clash-verge-rev/clash-verge-rev) v2.5.8. The desktop client's source and history remain in this repository, and its original introduction is kept in [README.upstream.md](README.upstream.md).

With thanks to:

- [clash-verge-rev/clash-verge-rev](https://github.com/clash-verge-rev/clash-verge-rev), the desktop base.
- [zzzgydi/clash-verge](https://github.com/zzzgydi/clash-verge), the original Clash Verge.
- [MetaCubeX/mihomo](https://github.com/MetaCubeX/mihomo), the proxy core.
- [ProjectClash/Clash](https://github.com/ProjectClash/Clash), the Apple mihomo SDK.
- [ProjectClash/Clash-Adapter](https://github.com/ProjectClash/Clash-Adapter), the packet-flow bridge.

Pinned versions, commits and checksums are listed in [ONEDAY-UPSTREAM.md](docs/ONEDAY-UPSTREAM.md).

## Star History

<a href="https://www.star-history.com/?repos=XKHoshizora%2FOneday&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=XKHoshizora/Oneday&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=XKHoshizora/Oneday&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=XKHoshizora/Oneday&type=date&legend=top-left" />
 </picture>
</a>

## License

GPL-3.0-only, as a derivative of Clash Verge Rev. See [LICENSE](LICENSE). Component notices ship with the app in [`ios/App/Resources/Licenses`](ios/App/Resources/Licenses).
