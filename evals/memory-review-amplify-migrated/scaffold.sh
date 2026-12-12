#!/bin/bash
set -euo pipefail
. "$(cd "$(dirname "$0")" && pwd)/../memory-fixtures/review.sh" amplify migrated
