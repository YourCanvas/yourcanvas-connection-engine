#!/bin/sh
# macOS has no mke2fs that keeps owners, so the disk is written as root in a throw-away container of the image.
set -eu
cd "$(dirname "$0")/.."
OUT=${1:-${YCE_MACHINE:-$HOME/.cache/yce-machine}}
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)
base=yce-machine-base:$$
trap 'docker rm -f "${cid:-}" > /dev/null 2>&1; docker rmi "$base" > /dev/null 2>&1; rm -f "$OUT/rootfs.tar" "$OUT/engine-root.img.new"' EXIT
docker build -q -f image/Dockerfile --target base -t "$base" . > /dev/null
machine=$(docker build -q -f vm/Dockerfile --build-arg ENGINE_IMAGE="$base" -t yce-machine .)
cid=$(docker create "$machine")
docker export "$cid" -o "$OUT/rootfs.tar"
docker run --rm --user root --entrypoint sh -v "$OUT:/out" "$machine" -c '
  set -e
  epoch=1767225600 uuid=3d9a6b0e-71c4-4f2a-b5e8-0c6f9d2e4a17
  mkdir /r && tar -xpf /out/rootfs.tar -C /r && rm -f /r/.dockerenv
  find /r -xdev -newermt @$epoch -exec touch -h -d @$epoch {} +
  size=$(( ($(du -sm /r | cut -f1) * 5 / 4 + 256 + 255) / 256 * 256 ))
  SOURCE_DATE_EPOCH=$epoch E2FSPROGS_FAKE_TIME=$epoch mke2fs -q -t ext4 -L yce-root -m 0 -O ^has_journal -U $uuid \
    -E hash_seed=$uuid,root_owner=0:0 -d /r /out/engine-root.img.new ${size}M'
docker run --rm --entrypoint sh "$machine" -c "
  echo \"chromium \$(dpkg-query -W -f '\${Version}' chromium)\"
  echo \"node \$(node --version)\"" > "$OUT/engine-root.versions.new"
mv -f "$OUT/engine-root.img.new" "$OUT/engine-root.img"
mv -f "$OUT/engine-root.versions.new" "$OUT/engine-root.versions"
echo "root disk: $OUT/engine-root.img, $(du -k "$OUT/engine-root.img" | cut -f1) KB on disk"
cat "$OUT/engine-root.versions"
