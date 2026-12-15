#!/bin/sh
# Chromium as an account user, for the automation library, which starts a browser by a path.
exec /usr/local/libexec/yce-account run "$YCE_ACCOUNT_UID" "$YCE_ACCOUNT_PROGRAM" "$@"
