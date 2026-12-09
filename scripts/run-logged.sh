#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
#
# Run a command with full stdout/stderr captured to .local/logs/ in this worktree.
#
# Usage:
#   scripts/run-logged.sh [--] <command> [<arg>...]
#   scripts/run-logged.sh -h | --help

set -u +e

print_usage() {
    cat <<'EOF'
Usage: scripts/run-logged.sh [--] <command> [<arg>...]

Run <command> with stdout and stderr redirected to a unique file under
<worktree>/.local/logs/ without streaming output to the terminal.

  On success (exit 0): prints a single summary line with duration and log path.
  On failure (exit != 0): prints exit code, duration, log path, and up to the
  last 40 lines of the log (capped at RUN_LOGGED_MAX_TAIL_BYTES, default 8192
  bytes), then exits with the command's exit code.
EOF
}

if [ $# -eq 0 ]; then
    print_usage >&2
    exit 2
fi

case "$1" in
    -h|--help)
        print_usage
        exit 0
        ;;
    --)
        shift
        if [ $# -eq 0 ]; then
            print_usage >&2
            exit 2
        fi
        ;;
esac

src=${BASH_SOURCE[0]}
while [ -L "$src" ]; do
    link_dir=$(CDPATH='' cd -- "$(dirname -- "$src")" 2>/dev/null && pwd -P) || break
    target=$(readlink -- "$src" 2>/dev/null) || break
    case "$target" in
        /*) src=$target ;;
        *) src="$link_dir/$target" ;;
    esac
done

script_dir=$(CDPATH='' cd -- "$(dirname -- "$src")" 2>/dev/null && pwd -P) || {
    printf 'run-logged: error: cannot resolve script directory for %s\n' "${BASH_SOURCE[0]}" >&2
    exit 1
}
repo_root=$(CDPATH='' cd -- "$script_dir/.." 2>/dev/null && pwd -P) || {
    printf 'run-logged: error: cannot resolve worktree root from %s\n' "$script_dir" >&2
    exit 1
}

log_dir="$repo_root/.local/logs"
if ! mkdir_err=$(mkdir -p -- "$log_dir" 2>&1); then
    printf 'run-logged: error: cannot create log directory %s: %s\n' "$log_dir" "$mkdir_err" >&2
    exit 1
fi

cmd_base=${1##*[\\/]}
# Keep only filename-safe ASCII characters so arbitrary command paths/names produce valid log names.
slug=$(printf '%s' "$cmd_base" | LC_ALL=C tr -c 'A-Za-z0-9._-' '_')
while case "$slug" in [._-]*) true ;; *) false ;; esac; do
    slug=${slug#?}
done
slug=${slug:0:40}
if [ -z "$slug" ]; then
    slug=cmd
fi

stamp=$(date +%Y%m%d-%H%M%S 2>/dev/null) || stamp=unknown
if ! log_file=$(mktemp -- "$log_dir/${stamp}-${slug}-XXXXXX.log" 2>&1); then
    printf 'run-logged: error: cannot create log file in %s: %s\n' "$log_dir" "$log_file" >&2
    exit 1
fi

if ! command exec 3>| "$log_file"; then
    printf 'run-logged: error: cannot open log file %s for writing\n' "$log_file" >&2
    exit 1
fi

now_ms() {
    if [ -n "${EPOCHREALTIME:-}" ]; then
        local rt=${EPOCHREALTIME/,/.}
        local sec=${rt%%.*}
        local frac=0
        if [ "$sec" != "$rt" ]; then
            frac=${rt#*.}
        fi
        frac="${frac}000"
        frac=${frac:0:3}
        printf '%s\n' "$(( 10#${sec:-0} * 1000 + 10#$frac ))"
    else
        printf '%s\n' "$(( SECONDS * 1000 ))"
    fi
}

format_duration_ms() {
    local ms=$1
    if [ "$ms" -lt 0 ]; then
        ms=0
    fi
    if [ "$ms" -lt 60000 ]; then
        local whole=$((ms / 1000))
        local centis=$(((ms % 1000) / 10))
        printf '%d.%02ds\n' "$whole" "$centis"
    else
        local total_s=$((ms / 1000))
        local mins=$((total_s / 60))
        local rem_s=$((total_s % 60))
        local tenths=$(((ms % 1000) / 100))
        printf '%dm%02d.%ds\n' "$mins" "$rem_s" "$tenths"
    fi
}

pwd_phys=$(pwd -P 2>/dev/null || pwd)
if [ "$pwd_phys" = "$repo_root" ]; then
    log_display=".local/logs/${log_file##*/}"
else
    log_display="$log_file"
fi

start_ms=$(now_ms)
( "$@" ) >&3 2>&3 3>&-
rc=$?
exec 3>&-
end_ms=$(now_ms)
duration=$(format_duration_ms "$((end_ms - start_ms))")

if [ "$rc" -eq 0 ]; then
    printf 'run-logged: PASS (%s) log=%s\n' "$duration" "$log_display"
else
    printf 'run-logged: FAIL (exit=%d, %s) log=%s\n' "$rc" "$duration" "$log_display"
    if [ -s "$log_file" ]; then
        default_max_tail_bytes=8192
        raw_max_tail_bytes=${RUN_LOGGED_MAX_TAIL_BYTES:-$default_max_tail_bytes}
        case "$raw_max_tail_bytes" in
            ''|*[!0-9]*)
                printf 'run-logged: warning: invalid RUN_LOGGED_MAX_TAIL_BYTES=%q; using %d\n' \
                    "$raw_max_tail_bytes" "$default_max_tail_bytes" >&2
                max_tail_bytes=$default_max_tail_bytes
                ;;
            *)
                if [ "${#raw_max_tail_bytes}" -gt 12 ]; then
                    printf 'run-logged: warning: out-of-range RUN_LOGGED_MAX_TAIL_BYTES=%q; using %d\n' \
                        "$raw_max_tail_bytes" "$default_max_tail_bytes" >&2
                    max_tail_bytes=$default_max_tail_bytes
                else
                    # Force base-10 so leading zeros (e.g. 08192) are not parsed as octal.
                    max_tail_bytes=$((10#$raw_max_tail_bytes))
                fi
                ;;
        esac

        tail_bytes=$(tail -n 40 -- "$log_file" | LC_ALL=C wc -c 2>/dev/null)
        tail_bytes=${tail_bytes//[[:space:]]/}
        case "$tail_bytes" in
            ''|*[!0-9]*) tail_bytes=0 ;;
        esac

        if [ "$max_tail_bytes" -eq 0 ]; then
            printf -- '--- tail suppressed (RUN_LOGGED_MAX_TAIL_BYTES=0; %d bytes in last 40 lines, see %s) ---\n' \
                "$tail_bytes" "$log_display"
        elif [ "$tail_bytes" -gt "$max_tail_bytes" ]; then
            printf -- '--- tail (last %d of %d bytes from last 40 lines; truncated at RUN_LOGGED_MAX_TAIL_BYTES=%d, see %s) ---\n' \
                "$max_tail_bytes" "$tail_bytes" "$max_tail_bytes" "$log_display"
            tail -n 40 -- "$log_file" | tail -c "$max_tail_bytes"
        else
            printf '%s\n' '--- tail (max 40 lines) ---'
            tail -n 40 -- "$log_file"
        fi
    fi
fi

exit "$rc"
