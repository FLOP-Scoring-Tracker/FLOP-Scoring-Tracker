#!/usr/bin/env bash
# Commit what changed under data/ as the Actions bot, and push it to main. The scheduled update workflow uses this for
# the indexer's data and for the record of posted appeal comments.
#
#   bash scripts/commit-data.sh "<commit message>" <path>...
#
# Only paths under data/ are accepted, and only those are staged, so the workflow can never commit anything else. The
# author and committer come from GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME and GIT_COMMITTER_EMAIL, which the
# workflow sets to the bot; the script stops if any is missing. When nothing under the given paths changed, it does
# nothing. A push that is rejected (another commit reached main first) is retried once, after
# `git pull --rebase origin main`; a second failure, or a rebase that conflicts, fails the script. A failed rebase is
# aborted, so the working tree keeps the new data and has no conflict markers, and the site can still be built from it.
#
# The push uses the credentials the checkout stored: the workflow's own GITHUB_TOKEN. A push made with that token does
# not start another workflow run, which is why updating data never loops.
set -euo pipefail

fail() {
  echo "commit-data: $1" >&2
  exit "${2:-1}"
}

[ "$#" -ge 2 ] || fail 'usage: commit-data.sh "<commit message>" <path under data/>...' 2
message="$1"
shift
[ -n "$message" ] || fail 'the commit message is empty' 2

for path in "$@"; do
  case "$path" in
    data | data/ | data/*) ;;
    *) fail "only paths under data/ may be committed (got \"$path\")" 2 ;;
  esac
  case "/$path/" in
    */../* | */./*) fail "a path may not contain . or .. parts (got \"$path\")" 2 ;;
  esac
done

for name in GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL; do
  [ -n "${!name:-}" ] || fail "$name is not set" 2
done

if [ -z "$(git status --porcelain -- "$@")" ]; then
  echo "commit-data: nothing changed under $*"
  exit 0
fi

git add -- "$@"
git commit --quiet -m "$message" -- "$@"
echo "commit-data: committed \"$message\""

if git push --quiet origin HEAD:main; then
  exit 0
fi

echo "commit-data: the push was rejected; rebasing onto origin/main and trying once more" >&2
if ! git pull --quiet --rebase origin main; then
  git rebase --abort || true
  fail 'the rebase onto origin/main failed; the data is committed here but was not pushed'
fi
git push --quiet origin HEAD:main
