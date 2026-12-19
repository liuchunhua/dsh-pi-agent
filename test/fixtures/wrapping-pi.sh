#!/bin/bash
# A wrapper that starts pi without `exec`, the way ad-hoc launch scripts do:
# bash runs the command as a child and does not pass a signal on to it.
set -e
node "$(dirname "$0")/fake-pi.mjs" "$@"
