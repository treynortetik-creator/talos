# BASH_ENV of every Chronos script the tests start: a one-second wait (the run's poll, a kill's grace) takes a twentieth of it. The scripts
# count polls, not the clock, so a 2 second limit is still reached at the second poll. Longer waits stay as they are.
sleep() { if [ "$1" = 1 ]; then command sleep 0.05; else command sleep "$@"; fi; }
