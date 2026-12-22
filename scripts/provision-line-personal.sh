#!/usr/bin/env bash
# Provision an existing dedicated Chrome for Testing service. Do not touch the
# browser's profile, saved credentials, display, permissions or consent.
set -euo pipefail
unit=porjai-omnichat-chrome.service
base=/opt/porjai-omnichat/extension
dir=/etc/systemd/system/$unit.d
drop=$dir/70-line-personal.conf
marker='# Managed by provision-line-personal.sh'
fail() { echo "$*" >&2; exit 1; }

check_build() {
  [[ -d $1 && ! -L $1 ]] || fail "Expected a built extension directory"
  [[ -z $(find "$1" ! -type d ! -type f -print -quit) ]] || fail "Unexpected link or special file"
  python3 - "$1" <<'PY'
import json, pathlib, re, sys
root = pathlib.Path(sys.argv[1])
manifest = json.loads((root / "manifest.json").read_text())
version = manifest["version"]
if (manifest.get("name") != "Omnichat Bridge" or not re.fullmatch(r"\d+\.\d+\.\d+", version)
    or manifest.get("options_page") != "line-personal.html"):
    sys.exit("Unexpected extension")
worker = manifest.get("background", {}).get("service_worker")
if worker != f"worker-{version}.js":
    sys.exit("Expected the versioned worker from pnpm build")
for name in (worker, "background.js", "line-personal.html", "line-personal-client.js",
             "LINE_PERSONAL_THIRD_PARTY_NOTICES.txt", "lib/line-personal-recovery.js",
             "lib/line-personal-forward.js"):
    if not (root / name).is_file():
        sys.exit("Missing build file: " + name)
if (root / "line-personal-probe.js").exists() or 'from "@evex-dev/linejs/base"' in (root / "line-personal-client.js").read_text():
    sys.exit("Use pnpm build output without probe code")
print(version)
PY
}

status() {
  systemctl show "$unit" -p ActiveState -p UnitFileState -p NRestarts -p Restart -p BindReadOnlyPaths
  echo "Verify personal_healthy and the poll timestamp in Bridge."
}

restart() {
  systemctl daemon-reload
  systemctl restart "$unit"
  sleep 7
  systemctl is-active --quiet "$unit"
}

case ${1:-status} in
  check) check_build "${2:-tmp/extension}"; exit ;;
  status) status; exit ;;
  install|rollback) [[ $EUID == 0 ]] || fail "Run install or rollback as administrator" ;;
  *) fail "Usage: bash scripts/provision-line-personal.sh check|status|install|rollback [build-directory]" ;;
esac

[[ ! -L $drop && ! -L $dir ]] || fail "Unexpected systemd symlink"
if [[ -e $drop ]]; then
  grep -Fxq "$marker" "$drop" || fail "Unmanaged drop-in"
fi
if [[ $1 == rollback ]]; then
  [[ -f $drop ]] || fail "No managed drop-in"
  disabled=$(mktemp "$dir/line-personal.disabled.XXXXXXXX")
  mv "$drop" "$disabled"
  restart
  status
  exit
fi

src=${2:-tmp/extension}
version=$(check_build "$src")
[[ -f $base/manifest.json ]] || fail "Missing installed base extension"
[[ $(systemctl show "$unit" -p User --value) == porjai-omnichat ]] || fail "Unexpected service user"
systemctl show "$unit" -p ExecStart --value | grep -F -- "--load-extension=$base " >/dev/null || fail "Unexpected extension path"
systemctl is-enabled --quiet "$unit" || fail "Enable the dedicated service at boot first"
[[ ! -e $dir/66-porjai-line-guard.conf ]] || fail "Remove the earlier prototype mount before installation"
backup=
if [[ -f $drop ]]; then
  previous=$(sed -n 's|^BindReadOnlyPaths=\(/opt/porjai-line-[0-9.]*\.[A-Za-z0-9]*\):.*|\1|p' "$drop")
  if [[ -d $previous ]] && diff -qr "$src" "$previous" >/dev/null; then
    echo "Already staged. Check service status."
    status
    exit
  fi
  [[ -d $previous && -f $previous/manifest.json ]] || fail "Cannot locate previous managed build"
  backup=$(mktemp "$dir/line-personal.previous.XXXXXXXX")
  cp -p "$drop" "$backup"
fi
target=$(mktemp -d "/opt/porjai-line-$version.XXXXXXXX")
cp -R --no-preserve=ownership,mode -- "$src/." "$target/"
check_build "$target"
chmod -R u=rwX,go=rX "$target"
install -d -m 755 "$dir"
tmp=$(mktemp "$dir/line-personal.XXXXXXXX")
printf '%s\n[Service]\nRestart=always\nRestartSec=5\nBindReadOnlyPaths=%s:%s\n' "$marker" "$target" "$base" > "$tmp"
chmod 644 "$tmp"
mv "$tmp" "$drop"
if ! ( set -e; systemctl daemon-reload && systemctl restart "$unit" && sleep 7 &&
  systemctl is-active --quiet "$unit" &&
  pid=$(systemctl show "$unit" -p MainPID --value) &&
  cmp "$target/worker-$version.js" "/proc/$pid/root$base/worker-$version.js" &&
  cmp "$target/background.js" "/proc/$pid/root$base/background.js" ); then
  if [[ -n $backup ]]; then
    mv "$backup" "$drop"
  else
    mv "$drop" "$tmp"
  fi
  restart
  fail "Activation failed. Restored the original service."
fi
status
