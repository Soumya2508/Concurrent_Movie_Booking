#!/usr/bin/env bash
# Full regression. Runs every suite against ONE running backend, in order, and prints
# a single table. Exit code is non-zero if anything failed.
#
#   ./scripts/regression.sh            PostgreSQL-only (the default configuration)
#   SHEDDER=redis ./scripts/regression.sh
#
# Suites that manage their own server lifecycle (hard kill, durability) start and stop
# their own process and are run last.
set -uo pipefail
cd "$(dirname "$0")/.."

export DB_HOST=${DB_HOST:-/tmp} DB_PORT=${DB_PORT:-5432}
export DB_USER=${DB_USER:-movies} DB_PASSWORD=${DB_PASSWORD:-movies123}
export DB_NAME=${DB_NAME:-movie_booking}
export REDIS_HOST=${REDIS_HOST:-127.0.0.1} REDIS_PORT=${REDIS_PORT:-6379}
export SHEDDER=${SHEDDER:-noop} PORT=${PORT:-3000}

pass=0; fail=0; declare -a RESULTS
run () {                       # run <label> <command...>
  local label="$1"; shift
  local out; out=$("$@" 2>&1); local rc=$?
  local line; line=$(printf '%s\n' "$out" | grep -E '^\s+[0-9]+ passed' | tail -1)
  [ -z "$line" ] && line=$(printf '%s\n' "$out" | grep -E '^# (pass|fail)' | tr '\n' ' ')
  if [ $rc -eq 0 ]; then pass=$((pass+1)); RESULTS+=("  PASS  ${label}|${line:-ok}")
  else fail=$((fail+1)); RESULTS+=("  FAIL  ${label}|${line:-see output}")
       printf '%s\n' "$out" | tail -25; fi
}

echo "=== typecheck ==="
run "typecheck (src + tests)" npx tsc -p tsconfig.tests.json --noEmit

echo "=== unit (no databases needed) ==="
run "unit / domain" npm run test:unit --silent

# One backend for every suite that needs one.
pkill -f "src/http/server.ts" 2>/dev/null; sleep 1
npx tsx src/infra/migrate.ts >/dev/null 2>&1
npx tsx src/infra/seed.ts    >/dev/null 2>&1
./node_modules/.bin/tsx src/http/server.ts >/tmp/regression-server.log 2>&1 &
SERVER=$!
for _ in $(seq 60); do curl -sf "localhost:$PORT/health" >/dev/null && break; sleep 0.4; done

echo "=== integration and audit (SHEDDER=$SHEDDER) ==="
run "integration"                     npm run test:integration --silent
run "I  api surface"                  node tests/audit/I-api-surface.mjs
run "P2 fundamentals"                 node tests/audit/P2-fundamentals.mjs
run "A  transactional cutoff"         npx tsx tests/audit/A-cutoff-transactional.ts
run "B  bounded waiting"              node tests/audit/B-bounded-waiting.mjs
run "C  lock ordering"                node tests/audit/C-ordering-api.mjs
run "T2 deadlock measurement"        node tests/audit/T2-deadlock.mjs
run "D0 targeted checks"             node tests/audit/D0-targeted-checks.mjs
run "D0b resource pressure"          node tests/audit/D0b-recheck.mjs
run "F13 clock semantics"             npx tsx tests/audit/F13-clock-semantics.ts
run "D  suite (D-1..D-26)"            node tests/audit/D-suite.mjs
run "D  races"                        npx tsx tests/audit/D-races.ts
run "G  missing scenarios"            node tests/audit/G-missing-scenarios.mjs
run "F  invariant classes"            node tests/audit/F-invariant-classes.mjs
run "H  redis reality"                node tests/audit/H-redis-reality.mjs
run "invariant harness"               npm run test:invariants --silent

kill $SERVER 2>/dev/null; wait $SERVER 2>/dev/null
pkill -f "src/http/server.ts" 2>/dev/null; sleep 1

echo "=== suites that manage their own server ==="
run "D  hard kill (SIGKILL)"          node tests/audit/D-hardkill.mjs
run "E  restart durability"           node tests/audit/E-durability.mjs

echo
printf '%s\n' "${RESULTS[@]}" | awk -F'|' '{printf "%-42s %s\n", $1, $2}'
echo
echo "  suites: $pass passed, $fail failed"
exit $((fail > 0))
