#!/bin/sh
PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
IFS= read -r command
case $command in
stop)
  echo stopping
  kill -TERM "$(cat /run/init.pid)"
  ;;
*)
  echo "unknown command; the one command is stop"
  ;;
esac
