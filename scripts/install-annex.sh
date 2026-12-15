#!/usr/bin/env bash
set -euo pipefail
umask 077
root=${ANNEX_HOME:-$HOME/.bridge-annex}
[[ $root == /* ]] || { echo 'ANNEX_HOME must be absolute.' >&2; exit 1; }
mkdir -p "$root/releases"
cd "$root"
tmp=$(mktemp -d "$root/.install.XXXXXXXX")
trap 'rm -rf -- "$tmp"' EXIT
release=__RELEASE__
action=${1:-install}
case $action in
  rollback) release=$(cat previous); [[ $release =~ ^[a-f0-9]{64}$ && -d releases/$release ]] || exit 1 ;;
  startup)
    [[ $root == "$HOME/.bridge-annex" && -f pairing.json && -x annex ]] || { echo 'Pair in the default home first.' >&2; exit 1; }
    units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
    mkdir -p "$units"
    cat > "$units/bridge-annex.service" <<'UNIT'
[Unit]
Description=Bridge Annex worker
[Service]
ExecStart=%h/.bridge-annex/annex start
Restart=on-failure
RestartPreventExitStatus=77
RestartSec=10
[Install]
WantedBy=default.target
UNIT
    systemctl --user daemon-reload
    systemctl --user enable --now bridge-annex.service
    exit ;;
  install|stage) [[ $release =~ ^[a-f0-9]{64}$ ]] || exit 1 ;;
  *) echo 'Use install, stage, rollback or startup.' >&2; exit 1 ;;
esac
if [[ ! -d releases/$release ]]; then
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) arch=x64; sha=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 ;;
    Linux-aarch64) arch=arm64; sha=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8 ;;
    *) echo 'Use 64-bit Linux with glibc.' >&2; exit 1 ;;
  esac
  url="https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-$arch.tar.gz"
  cd "$tmp"
  if command -v curl >/dev/null; then curl --proto '=https' -fsSL "$url" -o node.tgz
  else wget -qO node.tgz "$url"; fi
  echo "$sha  node.tgz" | sha256sum -c -
  base64 -d > worker.tgz <<'ANNEX'
__PAYLOAD__
ANNEX
  echo '__HASH__  worker.tgz' | sha256sum -c -
  mkdir -p release/node
  tar -xzf node.tgz --strip-components=1 -C release/node
  tar -xzf worker.tgz -C release
  export PATH="$tmp/release/node/bin:$PATH"
  cd release/package
  node --version
  npm ci --ignore-scripts --omit=dev --include=optional --no-fund --no-audit
  node worker.mjs check
  cd "$root"
  if [[ $action == stage ]]; then printf '%s' "$release" > "$tmp/release/.automatic"; fi
  mv -nT "$tmp/release" "releases/$release"
  [[ ! -d $tmp/release ]] || { echo 'Release already published.' >&2; exit 1; }
elif [[ $action == stage ]]; then
  slot="$root/releases/$release"
  PATH="$slot/node/bin:$PATH" "$slot/node/bin/node" "$slot/package/worker.mjs" check
fi
[[ $action != stage ]] || exit 0
cat > "$tmp/annex" <<'WRAPPER'
#!/usr/bin/env bash
set -euo pipefail
umask 077
export ANNEX_HOME=$(cd -- "$(dirname -- "$0")" && pwd)
base_path=$PATH
pointer=current
unset ANNEX_SUPERVISOR ANNEX_TRIAL
stop() {
  trap - INT TERM HUP
  kill -TERM "$!" 2>/dev/null || :
  wait "$!"
  exit $?
}
while :; do
  id=$(<"$ANNEX_HOME/$pointer")
  [[ $id =~ ^[a-f0-9]{64}$ ]] || { echo "Invalid $pointer release." >&2; exit 1; }
  slot="$ANNEX_HOME/releases/$id"
  export PATH="$slot/node/bin:$base_path"
  worker=("$slot/node/bin/node" "$slot/package/worker.mjs" "$@")
  if [[ ${1:-} != start ]]; then exec "${worker[@]}"; fi
  export ANNEX_SUPERVISOR=1
  if [[ $pointer == update-target ]]; then export ANNEX_TRIAL=1; else unset ANNEX_TRIAL; fi
  # Remember a stop during launch until the child PID is available.
  stopping=false
  trap 'stopping=true' INT TERM HUP
  "${worker[@]}" <&0 &
  trap stop INT TERM HUP
  if $stopping; then stop; fi
  code=0
  wait "$!" || code=$?
  trap - INT TERM HUP
  if (( code == 75 )); then pointer=update-target
  elif (( code == 76 )) && [[ $pointer == update-target ]]; then pointer=current
  else exit "$code"; fi
done
WRAPPER
chmod 700 "$tmp/annex"
mv -f "$tmp/annex" annex
if [[ $action == rollback ]]; then : > manual-updates; fi
if [[ ! -e current || $(cat current) != "$release" ]]; then
  [[ ! -e current ]] || cp current previous
  echo "$release" > "$tmp/current"
  mv -f "$tmp/current" current
fi
if [[ $action == rollback ]]; then
  echo 'Automatic updates are paused until you run the installer again.'
else
  rm -f "releases/$release/.automatic" update-target trial-pending manual-updates
  echo 'On startup or reconnect, this worker automatically installs and runs updates from its paired Bridge.'
fi
printf 'Installed %s. Restart a running worker to switch versions.\n' "$root/annex"
[[ -f pairing.json ]] || echo 'Run annex login, annex pair <private-url> "Device name", then annex start.'
