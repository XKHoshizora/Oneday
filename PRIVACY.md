# Privacy Policy

**Applies to:** the Oneday app for iPhone and iPad and its VPN extension,
including TestFlight builds, built from <https://github.com/XKHoshizora/Oneday>.

**Last updated:** 2026-12-23

Oneday is a free, open-source proxy client. It runs the
[mihomo](https://github.com/MetaCubeX/mihomo) proxy core inside an iOS VPN
extension. It has no user accounts and no server of its own.

## 1. Summary

- Oneday **collects nothing**. It contains no analytics, crash reporting,
  advertising or tracking code, and nothing is sent to the developer.
- Your nodes, subscription URLs and routing rules are stored **only on your
  device** (Section 3).
- Oneday connects only to the subscription servers and nodes you add, to the
  DNS resolvers listed in Section 4.4, and to a Google test address when it
  checks nodes (Section 4.3). It has no update check and does
  no IP or location lookup.
- Subscriptions are downloaded only when you import or refresh one. The
  selected node is checked automatically each time the VPN connects.

## 2. Who is responsible

The Oneday developer, reachable through the issue tracker at
<https://github.com/XKHoshizora/Oneday/issues>. Because Oneday collects no data,
the developer holds no data about you to request, correct or erase.

## 3. Data stored on your device

The app and its VPN extension share one App Group container. Oneday writes
these files to it:

- `profile.json`: the full text downloaded from each subscription and of each
  file you import (with the file's name), the subscription URLs, the nodes you
  added by link, and the selected node. This text contains your nodes'
  **server addresses, ports and credentials such as passwords or UUIDs**, and
  anything else the provider put in it. Subscription URLs often contain a
  personal token.
- `routing.json`: your routing exceptions (domains and IP ranges).
- `runtime.yaml`: the VPN configuration built from the two files above.
- `last-error.txt`: the last VPN error, shown in the app. It may name a node or
  server.

These four files are protected by iOS data protection until the device is first
unlocked after a restart, and are excluded from iCloud and computer backups.

For 「断线保护」 it also keeps the mode you chose, whether the VPN should be brought
back, and the times iOS recently restarted it. These three small files
can be read before the first unlock, because iOS may start the VPN by then. They
name no node, server or site, and are excluded from backups too.

The core keeps its own files in the same container: a cache that records the
name of the selected node, state files it keeps between runs, a log of its
startup steps (times and memory use, not
traffic), and a crash or memory report if it crashes or runs short of memory.
The app also copies the China routing lists there. Unlike the four files
above, these are not excluded from backups.

The app's own container holds a second copy of the core's working files, in
`Library/Caches/OnedayCore`, used to check nodes while the VPN is off. It also
holds one flag in the interface's web storage that records that the opening
animation has played.

iOS keeps a VPN entry for Oneday in Settings. It contains no node details.

If you allow notifications, Oneday shows one when the VPN could not be restored.
It is created on your device. No push service is involved, and it names no node
or site.

Oneday keeps **no traffic or connection log**. The core holds its last 100 log
lines in memory only. The VPN extension does not save them, and the app never
reads them.

Removing a subscription or node in the app deletes it from `profile.json`, and
from `runtime.yaml` the next time you open the app or connect. Removing the
last one deletes both files at once. `last-error.txt` is cleared the next time
you connect. Deleting the app deletes everything above.

## 4. Network connections

### 4.1 VPN traffic

If the VPN drops by accident, 「断线保护」 decides whether your traffic waits for it
or leaves your device directly; it is off unless you turn it on. Even 「严格」 cannot
hold everything back. Traffic can leave directly while iOS updates the app, after
a restart until the device is first unlocked, and in the seconds iOS needs to
restart the VPN after it was ended. Some traffic never enters a VPN on iOS, such
as parts of the system's own.

While the VPN is on, the extension passes your device's traffic to the mihomo
core. Traffic to local networks, to destinations on the bundled China lists,
and to exceptions you set to direct leaves your device directly. Everything
else goes through the node you selected. Oneday routes traffic by destination
only. It does not record it or send it anywhere else, and it shows only the
current upload and download speed. The core does not look up which app opened
a connection, and it does not accept connections from other devices on your
network.

Your node operator can see this traffic to the extent any proxy operator can.
Their privacy policy applies.

### 4.2 Subscriptions: when you import or refresh one

Oneday accepts only HTTPS subscription URLs. The request goes from your device
to that server, with a `User-Agent` naming the core and Oneday (currently
`ClashMeta/1.19.35 Oneday/0.1`), an `Accept` header and the standard headers
iOS adds. Each request uses a fresh session, so no cookies or cache carry
over. Redirects to non-HTTPS addresses are refused. So
are redirects to local or private addresses, except to the host you entered.
There is no automatic refresh.

You can import or refresh only while the VPN is off, so the request and the
lookup of the server's name use your device's own network and DNS settings,
not the resolvers in Section 4.4. The subscription server sees your IP address
and the full URL, including any token in it.

Node links and files are read on your device, and importing them makes no
network request. A scanned QR code is imported like typed text: a node link is
read on your device, and a subscription URL is downloaded as described
above.

### 4.3 Node checks

A node check requests `https://www.gstatic.com/generate_204`, a Google test
address, through the node and times the reply.

- **Automatic:** when the VPN connects, and when your network changes while it
  is on, Oneday checks the selected node.
- **When you select or check nodes:** selecting a node while the VPN is off
  checks it, and you can check one node or all of them. While the VPN is off,
  the app starts its own copy of the core for this. It looks up each node's
  server name through the resolvers in Section 4.4 and connects to the server
  directly.

Google sees the request coming from the node's address. Each node's server sees
your IP address.

### 4.4 DNS

The configurations Oneday generates use these resolvers. The named ones are
fixed in this version and use DNS over HTTPS. The row for node server names
applies whenever a node is used or checked, with the VPN on or off; the others
apply while the VPN is on.

| Lookups | Resolvers | Sent |
| --- | --- | --- |
| Names without a dot, names ending in `.lan`, `.home` and other private suffixes, and settings pages of common routers, unless your exceptions send them through the node; domains you set to direct | The DNS servers of the network you are on | directly, usually unencrypted |
| Other names on the China list, unless your exceptions send them through the node, and names of other direct connections | AliDNS `223.5.5.5`, DNSPod `1.12.12.12` | directly |
| Node server names | AliDNS `223.5.5.5`, DNSPod `1.12.12.12`, Cloudflare `1.1.1.1` | directly |
| All other names | Cloudflare `1.1.1.1`, Google `8.8.8.8` | through the selected node |

`223.5.5.5` and `119.29.29.29` (DNSPod) are also set as plain-DNS bootstrap
resolvers. If the DNS servers of your network cannot be read, `223.5.5.5` or
the resolvers for all other names answer instead. Resolvers see the names being
looked up. Those reached directly also see your IP address; those reached
through the node see the node's address.

### 4.5 Nothing else

Oneday makes no other connections. The interface is loaded from inside the app
and cannot open web pages. The China routing lists, built from
[dnsmasq-china-list](https://github.com/felixonmars/dnsmasq-china-list) and
[china-operator-ip](https://github.com/gaoyifan/china-operator-ip), ship inside
the app and change only with app updates. The configuration uses no GeoIP or
GeoSite data, so the core downloads none.

## 5. Camera, photos and files

- **Camera:** iOS asks for access the first time you scan a QR code. The code
  is read on your device and no images are kept. If you decline, you can still
  scan from a photo.
- **Photos:** scanning from a photo opens the iOS photo picker, which gives
  Oneday only the image you pick and no access to the rest of your library. The
  code is read on your device and the image is not kept.
- **Files:** importing from a file opens the iOS file picker. The file is read
  on your device.

## 6. Third parties

- **Apple** provides iOS, TestFlight and the App Store. If you install Oneday
  through TestFlight, Apple collects data under its own terms, such as crash
  reports and the feedback and screenshots you choose to send, and makes some
  of it available to the developer. See the
  [Apple Privacy Policy](https://www.apple.com/legal/privacy/).
- **mihomo**, packaged for Apple platforms by ProjectClash, runs on your device
  and does the proxying and DNS resolution.
- **Your node and subscription providers** are independent of Oneday and
  govern their own data handling.
- **The DNS resolvers** in Section 4.4 are run by Alibaba Cloud (AliDNS),
  Tencent (DNSPod), Cloudflare and Google. Google also runs the node check
  address. The DNS servers of the network you are on are run by whoever runs
  that network, often your internet provider, or are the ones you set in iOS.
- **GitHub** hosts the source code and the issue tracker. Anything you post in
  an issue is public.

## 7. Your controls

- Turn off the VPN to stop Oneday handling your traffic and DNS, and to stop
  automatic node checks.
- Remove subscriptions and nodes in the app to delete them from Oneday's files
  (Section 3).
- Change camera access in iOS Settings under Oneday.
- Delete the app to remove all of its data.

## 8. Children

Oneday is a network tool with no content directed at children, and it collects
no data from anyone.

## 9. Changes

Changes to this policy are made in the repository and are visible in its Git
history. The date at the top reflects the most recent change.

## 10. Contact

Open an issue at <https://github.com/XKHoshizora/Oneday/issues>. Do not include
subscription links, node links or server addresses in public issues.
