#!/bin/bash
# A wrapper that keeps pi from noticing the end of its input, the way a
# container run with a tty does: what the host closes is read by `cat`, and
# the pipe into pi stays open after it. A signal to this script is not passed
# on either — only one that reaches the whole process group stops pi.
set -e
exec 3<&0
( cat <&3; sleep 20 ) | node "$(dirname "$0")/fake-pi.mjs" "$@"
