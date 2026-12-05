#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

# Tasks run outside an interactive shell; explicitly enter the mise environment.
mise_bin="${MISE_BIN:-$(command -v mise || true)}"
if [[ -z "$mise_bin" && -x "$HOME/.local/bin/mise" ]]; then
    mise_bin="$HOME/.local/bin/mise"
fi
if [[ -n "$mise_bin" && "${JAVA_EXT_MISE_ACTIVE:-}" != 1 ]]; then
    export JAVA_EXT_MISE_ACTIVE=1
    exec "$mise_bin" exec -- bash ./dev.sh "$@"
fi

action="${1:-prepare}"
version="$(node -p 'require("./package.json").version')"
install_dependencies() {
    if [[ ! -x node_modules/.bin/tsc ]]; then
        if [[ -f package-lock.json ]]; then npm ci; else npm install --package-lock=false; fi
    fi
}
server() { ant -f ../build.xml add-extra-modules; }
bootstrap_server() {
    git -C .. submodule update --init --recursive
    for submodule in netbeans netbeans-l10n; do
        if [[ -n "$(git -C "../$submodule" status --porcelain)" ]]; then
            echo "$submodule has local changes. Use netbeans to build from the current sources." >&2
            return 2
        fi
    done
    ant -f ../build.xml apply-patches build-netbeans
    server
}
prepare() {
    install_dependencies
    if [[ ! -f nbcode/bin/nbcode.sh ]]; then
        if [[ -f ../netbeans/nbbuild/netbeans/java/modules/org-netbeans-modules-java-lsp-server.jar ]]; then
            server
        elif [[ -e ../netbeans/.git && -n "$(git -C ../netbeans status --porcelain -uno)" ]]; then
            ant -f ../build.xml build-netbeans
            server
        else
            bootstrap_server
        fi
    fi
    npm run compile
}
case "$action" in
    bootstrap) bootstrap_server; prepare ;;
    netbeans) ant -f ../build.xml build-netbeans; server ;;
    prepare) prepare ;;
    server) server ;;
    build) server; install_dependencies; npm run compile ;;
    watch) prepare; npm run watch ;;
    test) prepare; npm run test:unit ;;
    smoke) prepare; node ./out/test/runRuntimeSmoke.js ;;
    debug)
        prepare
        args=(--new-window "--extensionDevelopmentPath=$PWD")
        if [[ -n "${2:-}" ]]; then args+=("$(realpath "$2")"); fi
        code "${args[@]}"
        ;;
    package)
        # Ant needs a lockfile for npm ci and third-party license generation.
        [[ -f package-lock.json ]] || npm install --package-lock-only
        ant -f ../build.xml "-Dvsix.version=$version" build-vscode-ext
        ;;
    publish)
        [[ -n "${2:-}" && -f "$2" ]] || { echo 'Usage: bash dev.sh publish /path/to/reviewed.vsix' >&2; exit 2; }
        ../build/vsce/node_modules/.bin/vsce publish --packagePath "$2"
        ;;
    *) echo 'Usage: bash dev.sh {bootstrap|netbeans|prepare|server|build|watch|test|smoke|debug [project]|package|publish file.vsix}' >&2; exit 2 ;;
esac
