#!/usr/bin/env bash
set -euo pipefail

repo="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
case "${1:-status}" in
    status)
        integration="$(git -C "$repo" log -1 --first-parent --merges --grep='^Merge Oracle Java v' --format='%H' custom)"
        if [[ -n "$integration" ]]; then
            base="$(git -C "$repo" rev-parse "$integration^2")"
        else
            base="$(git -C "$repo" merge-base custom upstream/main)"
        fi
        printf 'Oracle base in custom: %s\n' "$base"
        printf '\nPinned build inputs\n'
        git -C "$repo" ls-tree custom netbeans netbeans-l10n vscode/package-lock.json
        printf '\nUpstream main and recent release tags\n'
        git -C "$repo" ls-remote --refs --sort=-version:refname upstream refs/heads/main 'refs/tags/v*' |
            awk '$2 == "refs/heads/main" || n++ < 11'
        ;;
    prepare)
        tag="${2:-}"
        checkout="${3:-}"
        if [[ ! "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ || -z "$checkout" ]]; then
            echo 'Usage: script/upstream-sync.sh prepare vX.Y.Z /path/to/new/worktree' >&2
            exit 2
        fi
        git -C "$repo" fetch --no-recurse-submodules upstream refs/heads/main:refs/remotes/upstream/main "refs/tags/$tag:refs/tags/$tag"
        git -C "$repo" worktree add -b "sync/$tag" "$checkout" custom
        git -C "$checkout" merge --no-ff -m "Merge Oracle Java $tag into custom" "$tag"
        printf '\nValidate %s with vscode/dev.sh bootstrap, test and smoke before merging into custom.\n' "$checkout"
        ;;
    *)
        echo 'Usage: script/upstream-sync.sh [status | prepare vX.Y.Z /path/to/new/worktree]' >&2
        exit 2
        ;;
esac
