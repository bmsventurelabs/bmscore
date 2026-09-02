#!/usr/bin/env bash
# Restart one dev app cleanly.
#
# `pkill -f "run-app.ts <app>"` is not enough: `tsx watch` spawns a child that survives
# the wrapper, keeps the port, and goes on serving the *old* environment — so a restart
# looks successful and changes nothing. Killing by listening port is what actually works.
set -u
app="$1"; port="$2"
pids=$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null || true)
[ -n "$pids" ] && kill $pids 2>/dev/null
pkill -f "run-app.ts $app" 2>/dev/null
sleep 2
pids=$(lsof -nP -iTCP:"$port" -sTCP:LISTEN -t 2>/dev/null || true)
[ -n "$pids" ] && kill -9 $pids 2>/dev/null
sleep 1
nohup pnpm "dev:$app" > "/tmp/bms-logs/$app.log" 2>&1 &
