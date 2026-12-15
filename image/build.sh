#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
docker build -q -f image/Dockerfile "$@" .
