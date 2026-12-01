#!/usr/bin/env bash
set -u
exec tail -n +1 -f -- "$1"
