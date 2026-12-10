#!/bin/sh
# Applies pending database migrations, then runs the given command (the API by default).
# `migrate deploy` takes a database advisory lock, so several replicas can start together.
set -e
./node_modules/.bin/prisma migrate deploy
exec "$@"
