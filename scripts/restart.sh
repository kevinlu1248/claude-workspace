#!/bin/sh
# Detached app restart used by the top-left restart button. Rebuilds from source
# and relaunches so the freshly compiled code — main, preload, AND renderer —
# loads. Spawned detached by the appRestart IPC handler so it outlives the
# dying old instance.
#
#   restart.sh <projectRoot> <dev|prod>
#
# dev : wait for the old electron-vite dev server to release the pinned port
#       (force-killing a straggler if it overstays), then `npm run dev` — which
#       rebuilds main/preload and serves the newest renderer. A fixed sleep was
#       racy: if the old server hadn't released the strictPort yet, the fresh
#       dev server failed to bind and you were left staring at old code.
# prod: `npm run build` (recompile the on-disk bundle) then `npm run start`.
ROOT="$1"
MODE="${2:-dev}"
cd "$ROOT" || exit 1

# The dying instance injected these into our env; a fresh dev/preview server
# must compute its own, so clear them.
unset ELECTRON_RENDERER_URL NODE_ENV

if [ "$MODE" = "prod" ]; then
  npm run build || exit 1
  exec npm run start
fi

# Poll up to ~15s for the old dev server to release the port; force-kill the
# holder once it overstays (~5s) so strictPort binding can't fail.
PORT="${TESSERACT_DEV_PORT:-5273}"
i=0
while [ "$i" -lt 60 ]; do
  PIDS=$(lsof -ti tcp:"$PORT" 2>/dev/null)
  if [ -z "$PIDS" ]; then
    break
  fi
  if [ "$i" -ge 20 ]; then
    kill -9 $PIDS 2>/dev/null
  fi
  i=$((i + 1))
  sleep 0.25
done

exec npm run dev
