#!/bin/sh
# image/seccomp.json is Docker's default system-call filter plus user namespaces, which Chromium's sandbox needs;
# it is Playwright's utils/docker/seccomp_profile.json (Apache-2.0).
set -eu
cd "$(dirname "$0")/../.."
# Test files given (test/browser/<name>.test.ts) run alone, else every file; other arguments go to node's runner. A
# --test-name-pattern needs its file: where the pattern leaves none of a file's tests, node runs the file's after hooks
# without waiting for its before hooks (Node 26), and the site such a hook starts then holds the file to its 180 s stop.
files=
for a; do
  shift
  case $a in test/browser/*.test.ts) files="$files $a" ;; *) set -- "$@" "$a" ;; esac
done
case " $* " in *" --test-name-pattern"*)
  [ -n "$files" ] || { echo "Give --test-name-pattern the test file it is in: pnpm test:browser --test-name-pattern=<name> test/browser/<file>.test.ts" >&2; exit 2; } ;;
esac
[ -n "$files" ] || files='test/browser/*.test.ts'
gallery=$(cd "${YC_GALLERY:-../yourcanvas-gallery}" 2>/dev/null && pwd) || gallery=
[ -n "$gallery" ] && [ -d "$gallery/sources" ] || { echo "The gallery is not beside this repo: check out yourcanvas-gallery there, or name its folder in YC_GALLERY." >&2; exit 1; }
image=$(sh image/build.sh -q)
set -f
exec docker run --rm --init --shm-size=1g --security-opt seccomp=image/seccomp.json \
  --mount "type=bind,source=$gallery/sources,target=/gallery/sources,readonly" -e YC_GALLERY=/gallery "$image" \
  timeout -k 15 720 node --import ./test/support/isolate.ts --test --test-concurrency=4 --test-timeout=60000 "$@" $files
