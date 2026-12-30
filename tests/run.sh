#!/usr/bin/env bash
# Runs the whole test suite from the repo root.
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2
node --test tests/*.test.mjs
exit $?
