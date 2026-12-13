#!/bin/sh
set -eu
# Change only the container's group database, never host socket permissions.
gid=$(stat -c %g /var/run/docker.sock)
group=$(getent group "$gid" | cut -d: -f1)
if [ -z "$group" ]; then
  group=qa-docker
  groupadd -g "$gid" "$group"
fi
usermod -aG "$group" www-data
