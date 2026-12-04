#!/usr/bin/env bash
# 全量测试入口。stress 默认不跑（约 3 分钟），要跑加 --stress。
set -u
FAILED=0
for t in smoke resilience consistency regressions config retry-consistency memory multiprocess bridge trigger-prune; do
  echo "=== $t ==="
  node "test/$t.mjs" || FAILED=$((FAILED + 1))
done
if [ "${1:-}" = "--stress" ]; then
  echo "=== stress ==="
  node test/stress.mjs || FAILED=$((FAILED + 1))
fi
if [ "$FAILED" -eq 0 ]; then
  echo "ALL PASS"
else
  echo "FAILED: $FAILED 个测试文件"
fi
exit "$FAILED"
