#!/bin/sh
# Railway entrypoint for Verdaccio: gives the volume to Verdaccio's user, sizes Node to the memory
# the service has, then runs start.mjs (checks, config, Verdaccio) and starts it again if it dies.
set -u
log() { echo "railway: $*"; }
STORAGE=/verdaccio/storage

# memory.max is the plan's limit. Some Railway machines don't have the file and start with only
# part of their memory, so there the limit is a guess from MemTotal.
max=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo missing)
total=$(awk '$1 == "MemTotal:" { print int($2 / 1024) }' /proc/meminfo)
case "$max" in
*[!0-9]*)
	if [ "$total" -lt 900 ]; then MEMORY_MB=476; elif [ "$total" -lt 1800 ]; then MEMORY_MB=1900; else MEMORY_MB=$total; fi
	log "memory: memory.max is $max, MemTotal ${total} MB; assuming ${MEMORY_MB} MB"
	;;
*)
	MEMORY_MB=$((max / 1048576))
	log "memory: the limit is ${MEMORY_MB} MB"
	;;
esac
export MEMORY_MB
# Package documents also pass through buffers outside Node's heap. With 0.5 GB, a heap of 53% or 60%
# got the service killed more often than 42% did in the same load test. A small service also collects
# garbage early, and the plugin may ask for that (--expose-gc).
if [ "$MEMORY_MB" -lt 700 ]; then heap=$((MEMORY_MB * 42 / 100)); else heap=$((MEMORY_MB / 2)); fi
[ "$heap" -gt 2048 ] && heap=2048
flags="--max-old-space-size=$heap"
[ "$MEMORY_MB" -lt 1500 ] && flags="$flags --max-semi-space-size=1 --expose-gc"

mkdir -p "$STORAGE/data"
find "$STORAGE" ! -user verdaccio ! -path "$STORAGE/lost+found*" -exec chown -h verdaccio:root {} + || log "could not change the owner of some files on the volume"

# dumb-init passes SIGTERM to the whole process group, so Node gets it directly; a second one
# from here would cut Verdaccio's clean shutdown short.
stopping=
trap 'stopping=1' TERM INT
while :; do
	su-exec verdaccio node $flags /railway/start.mjs &
	child=$!
	while :; do
		wait "$child"
		code=$?
		kill -0 "$child" 2>/dev/null || break
	done
	[ -n "$stopping" ] && exit 0
	case "$code" in
	134 | 137) log "Verdaccio ran out of memory (code $code). Raise the service's memory limit if this repeats. Starting it again" ;;
	*) log "Verdaccio stopped (code $code); starting it again in 3 seconds" ;;
	esac
	sleep 3 &
	wait $!
	[ -n "$stopping" ] && exit 0
done
