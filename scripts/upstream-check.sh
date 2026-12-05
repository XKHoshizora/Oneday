#!/usr/bin/env bash
# Prints one Markdown line for each pinned iOS upstream that is behind, and nothing when all are current.
# Lines must not change from week to week for the same state, or the workflow repeats its notification.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MAX_LIST_AGE_DAYS=30

sdk_pin="$(sed -n 's/^SDK_VERSION="\(.*\)"$/\1/p' "$ROOT/scripts/ios-prepare.sh")"
sdk_latest="$(gh api repos/ProjectClash/Clash/releases/latest --jq .tag_name)"
if [ "$sdk_pin" != "$sdk_latest" ]; then
  echo "- Apple mihomo SDK: pinned $sdk_pin, latest release $sdk_latest. https://github.com/ProjectClash/Clash/compare/$sdk_pin...$sdk_latest"
fi

adapter_pin="$(awk '/^## Apple packet-flow adapter/ { section = 1 } section && /^- Commit:/ { print $3; exit }' "$ROOT/docs/ONEDAY-UPSTREAM.md")"
adapter_changed="$(gh api "repos/ProjectClash/Clash-Adapter/compare/$adapter_pin...main" --jq '
  [.files[]?.filename | select(. == "Sources/ClashAdapter/PacketFlowBridge.swift" or . == "Sources/ClashAdapter/ProviderLifecycle.swift")
   | sub("^Sources/ClashAdapter/"; "")] | join(" and ")')"
if [ -n "$adapter_changed" ]; then
  echo "- Clash-Adapter: $adapter_changed changed since ${adapter_pin:0:7}. https://github.com/ProjectClash/Clash-Adapter/compare/$adapter_pin...main"
fi

lists_date="$(jq -r .version "$ROOT/ios/App/Resources/Routing/manifest.json")"
lists_age="$(jq -n --arg date "$lists_date" '(now - ($date + "T00:00:00Z" | fromdateiso8601)) / 86400 | floor')"
if [ "$lists_age" -gt "$MAX_LIST_AGE_DAYS" ]; then
  echo "- China routing lists: built from $lists_date sources, more than $MAX_LIST_AGE_DAYS days ago. Regenerate them with scripts/ios-update-routing.sh."
fi
