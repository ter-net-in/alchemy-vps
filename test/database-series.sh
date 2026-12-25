#!/bin/bash
# Full run on the suite's own VM. On shared machines use individual batches as described in docs/databases.md.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -z "${DB_UPGRADE_FROM:-}" ]; then
  base=7b047992d009f0453f3f2fcdbb08bd1781a2cdcb
  mkdir -p test/work/before-versions
  git archive "$base" src | tar -xf - -C test/work/before-versions
  export DB_UPGRADE_FROM=test/work/before-versions/hostd.js
  bun build test/work/before-versions/src/hostd/main.ts --target=bun --outfile="$DB_UPGRADE_FROM"
fi

for engine in postgres mysql mariadb; do
  export DB_ENGINE=$engine
  versions=$(bun -e 'import { tested, previous } from "./src/hostd/engines/versions.ts";
    const k = process.env.DB_ENGINE; console.log(tested[k].filter(v => v !== previous[k].version).join(" "))')
  for v in default $versions; do
    echo "$engine $v"
    bash test/prepare.sh 3600000 >/dev/null
    if [ "$v" = default ]; then
      unset DB_VERSION
      bun test/databases.ts
      bun test/database-versions.ts
      if [ "$engine" != postgres ]; then bun test/jobs.ts 8; fi
    else
      export DB_VERSION=$v
      bun test/database-versions.ts 1
      if [[ $v = 8.0.* ]]; then bun test/database-versions.ts 4 10; fi
      if [ "$engine" != postgres ]; then bun test/databases.ts 14 17; fi
      bun test/databases.ts 13
    fi
  done
done
