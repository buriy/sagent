#!/bin/sh
cd "$(dirname "$0")/.." || exit 1
exec node --test tests/screen-limits.test.js
