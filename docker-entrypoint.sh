#!/bin/sh
set -eu

browser_mode=$(printf '%s:%s' "${BROWSER_HEADLESS:-false}" "${BROWSER_DISABLE_XVFB:-false}" | tr '[:upper:]' '[:lower:]')
case "$browser_mode" in
    true:*|1:*|yes:*|on:*|new:*|shell:*|*:true|*:1|*:yes|*:on) exec node src/index.js "$@" ;;
esac

# Let Xvfb reserve a free display atomically, even after an unclean restart.
display_file=$(mktemp)
xvfb_pid=
app_pid=
cleanup() {
    if [ -n "$xvfb_pid" ]; then
        kill -TERM "$xvfb_pid" 2>/dev/null || true
        wait "$xvfb_pid" 2>/dev/null || true
    fi
    rm -f "$display_file"
}
stop() {
    if [ -n "$app_pid" ]; then
        kill -TERM "$app_pid" 2>/dev/null || true
    else
        exit 143
    fi
}
trap cleanup EXIT
trap stop TERM INT

Xvfb -displayfd 3 -screen 0 1920x1080x24 -nolisten tcp -ac 3>"$display_file" &
xvfb_pid=$!
attempt=0
while [ ! -s "$display_file" ]; do
    if ! kill -0 "$xvfb_pid" 2>/dev/null || [ "$attempt" -ge 50 ]; then
        echo 'Xvfb did not become ready' >&2
        exit 1
    fi
    attempt=$((attempt + 1))
    sleep 0.1
done
DISPLAY=":$(cat "$display_file")"
export DISPLAY

node src/index.js "$@" &
app_pid=$!
# A trapped signal interrupts wait; keep Xvfb alive until Node finishes draining.
set +e
while :; do
    wait "$app_pid"
    status=$?
    kill -0 "$app_pid" 2>/dev/null || break
done
exit "$status"
