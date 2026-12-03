#!/usr/bin/env bash
# One-click update + Windows x64 installer (embedded WSL runtime, RayenAlex/t3code update feed).
#
#   scripts/fork-release-windows.sh              pull origin/custom-dock-base, check, build, verify
#   scripts/fork-release-windows.sh --upstream   also merge pingdotgg/t3code main
#   scripts/fork-release-windows.sh --no-pull    build the checkout as it is
#
# Options: --upstream  --no-pull  --skip-checks  --no-build (update only)  --version <v>  --marker <text>
# Nothing is pushed or published. Uncommitted work is stashed for the merge, laid back afterwards
# and included in the package. Merges stay local; catalog conflicts are resolved key by key,
# any other conflict aborts the merge and restores the checkout.
set -euo pipefail

ROOT=${FORK_RELEASE_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}
# Run from a copy: stashing or merging may remove or rewrite this file while bash reads it.
if [[ -z "${FORK_RELEASE_COPY:-}" ]]; then
  copy=$(mktemp "${TMPDIR:-/tmp}/fork-release-windows.XXXXXXXX")
  cp "${BASH_SOURCE[0]}" "$copy"
  FORK_RELEASE_COPY=$copy FORK_RELEASE_ROOT=$ROOT exec bash "$copy" "$@"
fi
trap 'rm -f -- "$FORK_RELEASE_COPY"' EXIT
BRANCH=${BRANCH:-custom-dock-base}
UPSTREAM_URL=${UPSTREAM_URL:-https://github.com/pingdotgg/t3code.git}
UPDATE_REPOSITORY=${UPDATE_REPOSITORY:-RayenAlex/t3code}
# ~/.npmrc points at npmmirror, which lacks some prereleases the lockfile pins.
REGISTRY=${REGISTRY:-https://registry.npmjs.org/}
CATALOG_RE='^apps/[^/]+/src/i18n/translations/[^/]+\.json$'

resolve_node_bin() {
  if [[ -n "${NODE_BIN:-}" ]]; then
    if [[ -d "$NODE_BIN" ]]; then
      printf '%s\n' "$NODE_BIN"
      return 0
    elif [[ -x "$NODE_BIN" ]]; then
      dirname "$NODE_BIN"
      return 0
    fi
  fi
  local found
  if found=$(command -v node 2>/dev/null); then
    dirname "$found"
    return 0
  fi
  local vp_root="$HOME/.local/share/vite-plus/js_runtime/node"
  if [[ -d "$vp_root" ]]; then
    local required=""
    if [[ -f "$ROOT/package.json" ]]; then
      required=$(sed -nE 's/.*"node"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' "$ROOT/package.json" | head -1)
    fi
    if [[ -n "$required" && -x "$vp_root/$required/bin/node" ]]; then
      printf '%s\n' "$vp_root/$required/bin"
      return 0
    fi
    local candidate
    candidate=$(find "$vp_root" -mindepth 2 -maxdepth 3 -path '*/bin/node' -type f 2>/dev/null | sort -V | tail -1 || true)
    if [[ -n "$candidate" ]]; then
      dirname "$candidate"
      return 0
    fi
  fi
  return 1
}

pull_origin=1 merge_upstream=0 run_checks=1 build=1 app_version="" markers=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --upstream) merge_upstream=1 ;;
    --no-pull) pull_origin=0 ;;
    --skip-checks) run_checks=0 ;;
    --no-build) build=0 ;;
    --version) app_version=$2; shift ;;
    --marker) markers+=("$2"); shift ;;
    -h | --help) sed -n '2,11p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

cd "$ROOT"
NODE_BIN=$(resolve_node_bin || true)
export PATH="${NODE_BIN:+$NODE_BIN:}$HOME/.local/share/vite-plus/bin:$PATH"
export TMPDIR=${TMPDIR:-/tmp}
# Mobile-only native downloads in this postinstall hang without GitHub access.
export ENRICHED_MARKDOWN_ENABLE_CODE_HIGHLIGHT=0 ENRICHED_MARKDOWN_ENABLE_MATH=0
export CI=1

log() { printf '\033[1;36m[release]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[release]\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31m[release] FAILED:\033[0m %s\n' "$*" >&2; exit 1; }
run_logged() {
  local name=$1; shift
  if ! "$@" >"$work/$name.log" 2>&1 </dev/null; then
    tail -40 "$work/$name.log" >&2
    die "$name (full log: $work/$name.log)"
  fi
}

# ---------------------------------------------------------------- preflight
[[ "$(git rev-parse --abbrev-ref HEAD)" == "$BRANCH" ]] || die "checkout is not on $BRANCH"
for marker in MERGE_HEAD REBASE_HEAD CHERRY_PICK_HEAD; do
  [[ ! -e "$(git rev-parse --git-path "$marker")" ]] || die "a $marker operation is in progress"
done
[[ -z "$(git diff --name-only --diff-filter=U)" ]] || die "unresolved conflicts in the checkout"
command -v node >/dev/null 2>&1 || die "node not found; set NODE_BIN or add node to PATH"
[[ "$(node -p 'process.versions.node')" == "$(node -p 'require("./package.json").engines.node')" ]] \
  || die "node $(node -p 'require("./package.json").engines.node') is required"
start_head=$(git rev-parse HEAD)
work=$(mktemp -d "$TMPDIR/t3-fork-release.XXXXXXXX")
log "start at $(git log -1 --format='%h %s')"

# ------------------------------------------------- key-level catalog merge
cat >"$work/merge_catalog.py" <<'PY'
"""Resolve unmerged flat i18n catalogs: keep ours, apply theirs' edits/deletions where ours kept
the base, append theirs' new keys. Untouched entries keep their exact formatting."""
import json, re, subprocess, sys

def stage(n, path):
    out = subprocess.run(["git", "show", f":{n}:{path}"], capture_output=True)
    return out.stdout.decode() if out.returncode == 0 else None

def segments(raw):
    lines = raw.split("\n")
    starts = [i for i, l in enumerate(lines) if re.match(r'^  "[^"]+": ', l)]
    out = {}
    for n, i in enumerate(starts):
        end = starts[n + 1] if n + 1 < len(starts) else len(lines) - 2
        text = "\n".join(lines[i:end]).rstrip()
        text = text[:-1] if text.endswith(",") else text
        ((k, v),) = json.loads("{" + text + "}").items()
        out[k] = (v, text)
    return out

failed = False
for path in sys.argv[1:]:
    raw_base, raw_ours, raw_theirs = stage(1, path), stage(2, path), stage(3, path)
    if raw_ours is None or raw_theirs is None:
        print(f"  {path}: one side deleted it"); failed = True; continue
    base = json.loads(raw_base) if raw_base else {}
    ours, theirs = json.loads(raw_ours), json.loads(raw_theirs)
    merged, conflicts = {}, []
    for k, v in ours.items():
        if k in theirs:
            t = theirs[k]
            if t == v or k not in base or base[k] == t: merged[k] = v
            elif base[k] == v: merged[k] = t
            else: conflicts.append(k); merged[k] = v
        elif k in base:
            if base[k] != v: conflicts.append(k); merged[k] = v
        else:
            merged[k] = v
    for k, t in theirs.items():
        if k not in merged and k not in ours and k not in base: merged[k] = t
    if conflicts:
        print(f"  {path}: {len(conflicts)} entries edited on both sides, e.g. {conflicts[:3]}"); failed = True; continue
    seg_ours, seg_theirs = segments(raw_ours), segments(raw_theirs)
    parts = []
    for k, v in merged.items():
        for seg in (seg_ours, seg_theirs):
            if k in seg and seg[k][0] == v: parts.append(seg[k][1]); break
        else:
            parts.append("\n".join(json.dumps({k: v}, ensure_ascii=False, indent=2).split("\n")[1:-1]))
    text = "{\n" + ",\n".join(parts) + "\n}\n"
    assert json.loads(text) == merged
    open(path, "w", encoding="utf-8", newline="\n").write(text)
    subprocess.run(["git", "add", "--", path], check=True)
    print(f"  {path}: resolved ({len(ours)} ours, {len(theirs)} theirs -> {len(merged)})")
sys.exit(1 if failed else 0)
PY

resolve_catalogs() {
  local catalogs
  catalogs=$(git diff --name-only --diff-filter=U | grep -E "$CATALOG_RE" || true)
  [[ -z "$catalogs" ]] || python3 -I "$work/merge_catalog.py" $catalogs
}

# ------------------------------------------------------ uncommitted work
stash_ref=""
restore_work() {
  [[ -n "$stash_ref" ]] || return 0
  if [[ -e "$(git rev-parse --git-path MERGE_HEAD)" ]]; then git merge --abort || true; fi
  log "laying uncommitted work back"
  local ok=0 conflicted selector
  # stash apply/drop want stash@{n}; the hash pins the entry this run created.
  selector=$(git stash list --format='%gd %H' | awk -v h="$stash_ref" '$2 == h { print $1; exit }')
  [[ -n "$selector" ]] || { warn "stash $stash_ref is gone"; stash_ref=""; return 1; }
  if git stash apply "$selector" >"$work/stash-apply.log" 2>&1; then
    ok=1
  else
    # Accept only catalog conflicts; anything else (or a failed untracked restore) keeps the stash.
    conflicted=$(git diff --name-only --diff-filter=U)
    if [[ -n "$conflicted" ]] && ! grep -qvE "$CATALOG_RE" <<<"$conflicted" \
      && resolve_catalogs >>"$work/stash-apply.log" 2>&1 \
      && [[ -z "$(git diff --name-only --diff-filter=U)" ]]; then
      git reset -q
      ok=1
    fi
  fi
  if [[ $ok -eq 1 ]]; then
    git stash drop -q "$selector" || warn "could not drop $selector; remove it by hand once you checked it"
    stash_ref=""
  else
    cat "$work/stash-apply.log" >&2
    warn "uncommitted work did not apply cleanly; it is kept in: git stash list ($stash_ref)"
    stash_ref=""
    return 1
  fi
}
on_exit() {
  local rc=$?
  if [[ $rc -ne 0 && -n "$stash_ref" ]]; then restore_work || true; fi
  if [[ $rc -ne 0 && "$(git rev-parse HEAD)" != "$start_head" ]]; then
    warn "new local commits since start; undo with: git reset --keep $start_head"
  fi
  [[ $rc -ne 0 ]] && warn "logs kept in $work" || rm -rf -- "$work"
  rm -f -- "$FORK_RELEASE_COPY"
}
trap on_exit EXIT

if [[ $pull_origin -eq 1 || $merge_upstream -eq 1 ]] && [[ -n "$(git status --porcelain)" ]]; then
  log "stashing uncommitted work ($(git status --porcelain | wc -l) entries)"
  git stash push -u -q -m "fork-release-windows: uncommitted work $(date +%F_%T)"
  stash_ref=$(git rev-parse -q --verify refs/stash)
  [[ -z "$(git status --porcelain)" ]] || die "checkout not clean after stashing"
fi

# ---------------------------------------------------------------- merges
merged_any=0
merge_ref() {
  local ref=$1 label=$2
  if git merge-base --is-ancestor "$ref" HEAD; then log "$label: already merged"; return; fi
  if git merge-base --is-ancestor HEAD "$ref"; then
    git merge -q --ff-only "$ref"; log "$label: fast-forwarded"; merged_any=1; return
  fi
  log "$label: merging $(git rev-list --count HEAD.."$ref") commits"
  if ! git -c merge.renameLimit=20000 merge --no-ff --no-commit "$ref" >"$work/merge.log" 2>&1; then
    resolve_catalogs || true
    local left
    left=$(git diff --name-only --diff-filter=U)
    if [[ -n "$left" ]]; then
      echo "$left" | sed 's/^/    /' >&2
      git merge --abort
      die "$label: these files need a manual merge; nothing was changed"
    fi
  fi
  git commit -q --no-verify -m "Merge $label into $BRANCH"
  log "$label: merged as $(git rev-parse --short HEAD)"
  merged_any=1
}

if [[ $pull_origin -eq 1 ]]; then
  git fetch -q origin "$BRANCH"
  merge_ref "origin/$BRANCH" "remote-tracking branch 'origin/$BRANCH'"
fi
if [[ $merge_upstream -eq 1 ]]; then
  git fetch -q "$UPSTREAM_URL" main
  merge_ref FETCH_HEAD "upstream/main ($(git rev-parse --short FETCH_HEAD))"
fi

# --------------------------------------------- dependencies and catalogs
log "installing dependencies"
run_logged dependencies vp i -- --registry="$REGISTRY"

if [[ $merged_any -eq 1 ]] && ! vp run i18n:check >"$work/i18n-check.log" 2>&1 </dev/null; then
  log "regenerating translation catalogs"
  for app in web mobile desktop; do (cd "apps/$app" && run_logged "i18n-$app" vp run i18n:generate); done
  vp fmt apps/web/src/i18n/translations apps/mobile/src/i18n/translations apps/desktop/src/i18n/translations >/dev/null 2>&1
  run_logged i18n-check vp run i18n:check
  git add apps/web/src/i18n/translations apps/mobile/src/i18n/translations apps/desktop/src/i18n/translations
  git commit -q --no-verify -m "i18n: regenerate catalogs after the merge"
  log "catalogs regenerated as $(git rev-parse --short HEAD)"
fi

restore_work || die "resolve the stash by hand, then rerun with --no-pull"

# ---------------------------------------------------------------- checks
if [[ $run_checks -eq 1 ]]; then
  log "typechecking contracts, server, web and desktop"
  run_logged typecheck vp run --filter @t3tools/contracts --filter t3 --filter @t3tools/web \
    --filter @t3tools/desktop --concurrency-limit 2 typecheck
  vp run i18n:check >"$work/i18n-final.log" 2>&1 </dev/null \
    || warn "translation catalogs do not match the source (uncommitted work?); see $work/i18n-final.log"
fi

if [[ $build -eq 0 ]]; then
  log "updated; skipping the build (--no-build)"
  echo "  branch: $(git status -sb | head -1 | sed 's/^## //')"
  exit 0
fi

# ---------------------------------------------------------------- version
if [[ -z "$app_version" ]]; then
  manifest=$(node -p 'require("./apps/desktop/package.json").version')
  base="${manifest%.*}.$(( ${manifest##*.} + 1 ))"
  day=$(date -u +%Y%m%d)
  last=$(ls release/*/T3-Code-*-nightly."$day".*-x64.exe 2>/dev/null \
    | sed -E 's/.*nightly\.[0-9]{8}\.([0-9]+)-x64\.exe$/\1/' | sort -n | tail -1 || true)
  app_version="$base-nightly.$day.$(( ${last:-5464} + 1 ))"
fi
export APP_VERSION="$app_version"
export T3CODE_DESKTOP_UPDATE_REPOSITORY="$UPDATE_REPOSITORY"
export T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR=true
markers=("$app_version" "${markers[@]}")

out=$(mktemp -d "$ROOT/release/windows-x64-wsl-fork-feed-$(git rev-parse --short=10 HEAD).XXXXXXXX")
log "building $app_version into ${out#$ROOT/}"
git status --porcelain | sort >"$work/status-before"

# ------------------------------------------------------------------ build
log "1/5 server and web bundle"
run_logged server-build vp run --filter t3 build
[[ -s apps/server/dist/client/index.html ]] || die "client bundle missing"

log "2/5 Linux single executable"
rm -rf apps/server/dist-exe
run_logged sea-build node apps/server/scripts/cli.ts build-exe --verbose
[[ -s apps/server/dist-exe/t3 ]] || die "single executable missing"

log "3/5 resource monitor (linux-x64; Windows one is reused, no MSVC here)"
run_logged cargo cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml \
  --target x86_64-unknown-linux-gnu
mkdir -p "$out/resource-monitor/linux-x64" "$out/runtime"
cp native/resource-monitor/target/x86_64-unknown-linux-gnu/release/t3-resource-monitor "$out/resource-monitor/linux-x64/"

log "4/5 WSL runtime archive"
run_logged cli-archive node scripts/build-cli-archive.ts --platform linux --arch x64 --version "$app_version" \
  --resource-monitor-dir "$out/resource-monitor" --output-dir "$out/runtime"
runtime="$out/runtime/t3-$app_version-linux-x64.tar.gz"
[[ -s "$runtime" ]] || die "runtime archive missing"

log "5/5 Windows installer"
run_logged desktop-build node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64 \
  --build-version "$app_version" --wsl-runtime "$runtime" --output-dir "$out"
installer="$out/T3-Code-$app_version-x64.exe"
[[ -s "$installer" && -s "$out/nightly.yml" && -s "$installer.blockmap" ]] || die "installer output missing"
cp "$work"/{server-build,sea-build,cli-archive,desktop-build}.log "$out/"

git status --porcelain | sort >"$work/status-after"
cmp -s "$work/status-before" "$work/status-after" || die "the build changed the checkout"

# ----------------------------------------------- verify the final installer
log "verifying the installer"
seven_zip=$(find ~/.cache/electron-builder -path '*7zip*' -name 7zz -type f | head -1)
[[ -x "$seven_zip" ]] || die "7zz not found under ~/.cache/electron-builder"
"$seven_zip" e -y -o"$work/nsis" "$installer" '$PLUGINSDIR/app-64.7z' >/dev/null
"$seven_zip" x -y -o"$work/app" "$work/nsis/app-64.7z" >/dev/null
res="$work/app/resources"
grep -q "owner: ${UPDATE_REPOSITORY%/*}" "$res/app-update.yml" && grep -q "repo: ${UPDATE_REPOSITORY#*/}" "$res/app-update.yml" \
  || die "update feed is not $UPDATE_REPOSITORY"
cmp -s "$res/wsl-runtime.tar.gz" "$runtime" || die "embedded WSL runtime differs from the archive built"
mkdir -p "$work/rt" && tar -xzf "$runtime" -C "$work/rt"
sea=$(find "$work/rt" -type f -name t3 | head -1)
asar_js=$(find node_modules/.pnpm -path '*@electron+asar@*/node_modules/@electron/asar/lib/asar.js' | head -1)
node -e "require(process.argv[1]).extractAll(process.argv[2], process.argv[3])" "$ROOT/$asar_js" "$res/server.asar" "$work/asar"
for marker in "${markers[@]}"; do
  grep -qaF -- "$marker" "$sea" || die "WSL backend lacks \"$marker\""
  grep -qlF -- "$marker" "$work"/asar/apps/server/dist/*.mjs "$work"/asar/apps/server/dist/client/assets/*.js \
    || die "Windows backend lacks \"$marker\""
done
python3 -I - "$out/nightly.yml" "$installer" <<'PY' || die "nightly.yml does not match the installer"
import base64, hashlib, sys
text = open(sys.argv[1]).read(); data = open(sys.argv[2], "rb").read()
assert f"sha512: {base64.b64encode(hashlib.sha512(data).digest()).decode()}" in text
assert f"size: {len(data)}" in text
PY
run_logged smoke node scripts/smoke-cli-archive.ts --archive "$runtime" --expect-version "$app_version"
grep -q 'Validated Windows payload' "$out/desktop-build.log" || die "payload validation missing from the build log"

log "DONE $app_version"
echo "  installer: $installer"
echo "  size:      $(du -h "$installer" | cut -f1), sha256 $(sha256sum "$installer" | cut -d' ' -f1)"
echo "  branch:    $(git status -sb | head -1 | sed 's/^## //')"
if [[ "$(git rev-parse HEAD)" != "$start_head" ]]; then
  echo "  new local commits (not pushed):"; git log --format='    %h %s' "$start_head"..HEAD --first-parent
fi
[[ -z "$(git status --porcelain)" ]] || echo "  packaged with $(git status --porcelain | wc -l) uncommitted entries"
