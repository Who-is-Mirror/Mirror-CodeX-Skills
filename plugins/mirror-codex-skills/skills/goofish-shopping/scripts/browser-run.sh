#!/usr/bin/env bash
set -euo pipefail
goofish_root="$1"
goofish_script="$2"
shift 2
cd "$goofish_root"

if [[ -z "${GOOFISH_PLAYWRIGHT_PATH:-}" ]]; then
    goofish_modules="$(npm root -g 2>/dev/null || true)"
    for goofish_candidate in \
        "$goofish_modules/playwright" "$goofish_modules/playwright-core" \
        "$goofish_modules/@playwright/cli/node_modules/playwright-core"; do
        if [[ -n "$goofish_modules" && -f "$goofish_candidate/package.json" ]]; then
            GOOFISH_PLAYWRIGHT_PATH="$goofish_candidate"
            break
        fi
    done
fi
if [[ -z "${GOOFISH_PLAYWRIGHT_PATH:-}" || ! -f "$GOOFISH_PLAYWRIGHT_PATH/package.json" ]]; then
    printf '%s\n' '{"stage":"browser_dependency_missing","dependency":"playwright"}' >&2
    exit 1
fi
export GOOFISH_PLAYWRIGHT_PATH

goofish_weston_root="$PWD/weston-test/usr"
if [[ -x "$goofish_weston_root/bin/weston" ]]; then
    goofish_weston_lib="$goofish_weston_root/lib/x86_64-linux-gnu"
    goofish_weston=(
        env "LD_LIBRARY_PATH=$goofish_weston_lib:$goofish_weston_lib/weston"
        "WESTON_MODULE_MAP=headless-backend.so=$goofish_weston_lib/libweston-13/headless-backend.so;kiosk-shell.so=$goofish_weston_lib/weston/kiosk-shell.so"
        "$goofish_weston_root/bin/weston"
    )
elif command -v weston >/dev/null; then
    goofish_weston=(weston)
else
    printf '%s\n' '{"stage":"browser_dependency_missing","dependency":"weston"}' >&2
    exit 1
fi

exec 9> .workflow-browser.lock
if ! flock -n 9; then
    printf '%s\n' '{"stage":"browser_busy"}'
    exit 75
fi
mkdir -p data
goofish_socket_dir="$(mktemp -d /tmp/goofish-workflow.XXXXXX)"
env -u DISPLAY -u WAYLAND_DISPLAY XDG_RUNTIME_DIR="$goofish_socket_dir" \
    "${goofish_weston[@]}" --no-config --backend=headless --width=1280 --height=900 --use-pixman \
    --shell=kiosk --socket=goofish-private --idle-time=0 > data/weston.log 2>&1 &
goofish_compositor_pid=$!
trap 'kill "$goofish_compositor_pid" 2>/dev/null || true; wait "$goofish_compositor_pid" 2>/dev/null || true; rmdir "$goofish_socket_dir" 2>/dev/null || true' EXIT
for goofish_attempt in {1..20}; do
    if [[ -S "$goofish_socket_dir/goofish-private" ]]; then break; fi
    if ! kill -0 "$goofish_compositor_pid" 2>/dev/null; then break; fi
    sleep 0.2
done
if [[ ! -S "$goofish_socket_dir/goofish-private" ]]; then
    printf '%s\n' '{"stage":"browser_display_failed","log":"data/weston.log"}' >&2
    exit 1
fi

goofish_browser_env=(
    env -u DISPLAY "XDG_RUNTIME_DIR=$goofish_socket_dir" WAYLAND_DISPLAY=goofish-private
    "GOOFISH_RUNTIME=$PWD"
)
if [[ -d "$PWD/browser-libs" ]]; then
    goofish_browser_libs="$PWD/browser-libs/usr/lib/x86_64-linux-gnu:$PWD/browser-libs/lib/x86_64-linux-gnu"
    goofish_browser_env+=("LD_LIBRARY_PATH=$goofish_browser_libs${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}")
fi
"${goofish_browser_env[@]}" node "$goofish_script" "$@"
