## Oneday 0.1.0 prototype

- Fix startup on current iOS simulators and add the Oneday paper-boat app icon with dark and tinted variants.
- Add an iOS prototype with Clash subscription import, node selection, and a personally signed VPN extension for VLESS + REALITY and Hysteria2.
- Import vless:// and hysteria2:// node links alongside subscriptions, skipping links of unsupported types.
- Add a dark appearance that follows the system setting, including the launch screen.
- Write the home verse stroke by stroke on first launch, replay it quickly afterwards, and finish it on tap.
- Keep the selected node when refreshing a subscription.
- Fix a blank screen when returning to the app after iOS reclaims its web content in the background.
- Fix the 「添加节点」 input being hidden behind the keyboard or its toolbar after relaunching the app, with third-party keyboards, or on the first tap before any node is added.
- Group nodes by subscription, file and 「独立节点」, add more from the + button, and delete single nodes, whole groups or everything.
- Show live download and upload speed with the connected time, and animate the connect button through idle, connecting and connected.
- Trim the home screen footer to the app's name.
- Fix vless:// REALITY links that showed connected but carried no traffic on servers requiring post-quantum key exchange.
- Reject subscriptions that redirect to local or private network addresses, or whose YAML references expand into an oversized configuration.
- Route mainland China sites and addresses directly and everything else through the selected node, with 「分流」 exceptions by domain, suffix or IP range that apply at once while connected.
- Fix vless:// links shared from Shadowrocket failing to import, and REALITY links without a client fingerprint failing to connect.
- Add 「扫描二维码」 to 「添加节点」, which reads node or subscription QR codes with the camera or from a photo and imports them.
- Fix a slow swipe on a node, group or 「分流」 exception snapping back halfway instead of showing or hiding 「删除」.
- Show whether each node works, with its latency or the step where it fails, before and after connecting.
- Fix a connection that showed connected but carried no traffic after reconnecting or after the network changed, and update the core to mihomo 1.19.34.
- Update the mainland China domain and address lists to 2026-12-05; the address list now holds only ranges that are routed.

## v2.5.8

<details>
<summary><strong> 🐞 修复问题 </strong></summary>

- 修复系统托盘代理组行不显示延迟、超时项与未测过项无法区分的问题
- 修复不同订阅源的同名节点测速和延迟显示指向错误节点的问题
- 修复端口设置混淆保存值与运行值、输入无效时缺少提示的问题
- 修复已有内核进程阻止启动时缺少多语言说明和处理建议的问题
- 修复从开始菜单再次打开应用后，窗口反复弹出并提示启动失败的问题
- 修复多个代理集合包含同名节点时，代理组中的节点变灰并显示 ambiguous、无法选择的问题
- 修复手动更新时重复下载后台已下载的安装包、启动时选「稍后」后每次启动都重新下载的问题
- 修复下载更新时镜像缓慢或卡住不会切换下载地址、点击「取消」无法中止下载的问题
- 修复关闭「自动检查更新」后，启动时仍弹出已下载更新的安装提示的问题
- 修复从 Dock 退出、注销或关机时，应用可能长时间卡住无法退出的问题
- 修复宽窗口下「订阅」页每行显示过多卡片，导致配置名称被截断的问题

**🖥️ Windows**

- 修复 Windows 升级后因文件权限异常无法启动、需要手动清理配置的问题
- 修复 Windows 服务启动类型被改为手动后，软件启动卡住约两分钟的问题，并提供一键修复
- 修复 Windows 长时间运行后，托盘菜单点击无响应的问题

**🍎 macOS**

- 修复 macOS 关闭 TUN 或退出后，系统 DNS 仍停留在 `114.114.114.114` 导致无法解析域名的问题

**🖥️/🍎 Windows/macOS**

- 修复 Windows/macOS 打开系统托盘菜单时，节点延迟与自动选择状态未刷新的问题

</details>

<details>
<summary><strong> ✨ 新增功能 </strong></summary>

- 新增系统托盘代理组中的「测试延迟」菜单项

</details>

<details>
<summary><strong> 🚀 优化改进 </strong></summary>

- 优化端口设置窗口的实现，精简重复代码
- 优化侧边栏流量图表的 CPU 占用

**🖥️ Windows**

- 优化 Windows 服务安全检查未通过时的提示：启动、安装或修复服务时说明原因与内核占用，并提供处理方法

</details>
