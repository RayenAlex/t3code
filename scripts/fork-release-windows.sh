#!/usr/bin/env bash
set -euo pipefail

ROOT=${FORK_RELEASE_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}
BRANCH=${BRANCH:-custom-dock-base}
UPSTREAM_URL=${UPSTREAM_URL:-https://github.com/pingdotgg/t3code.git}
UPDATE_REPOSITORY=${UPDATE_REPOSITORY:-RayenAlex/t3code}
REGISTRY=${REGISTRY:-https://registry.npmjs.org/}
RELEASE_DIR_NAME=${RELEASE_DIR_NAME:-windows-x64-latest}
CATALOG_RE='^apps/[^/]+/src/i18n/translations/[^/]+\.json$'

usage() {
  cat <<'EOF'
Isolated Windows x64 release builder and branch sync helper.

Usage:
  scripts/fork-release-windows.sh --sync [--remote <remote> --branch <branch>] [--upstream]
  scripts/fork-release-windows.sh [--no-pull] [--ref <rev>] [--ignore-dirty] [--skip-checks] [--prepare-only] [--version <v>] [--marker <text>]

Modes:
  --sync           Fetch and merge the current branch upstream into a clean checkout without building.
  --no-build       Alias for --sync.
  --remote, --branch  With --sync, select a configured remote and branch together.
  --upstream       With --sync, also merge upstream main.
  --no-pull        Build the committed HEAD SHA in an isolated detached worktree without syncing (default in build mode).
  --ref <rev>      Build a specific committed revision in an isolated detached worktree.
  --ignore-dirty   Allow building the committed SHA when the caller checkout has uncommitted changes (uncommitted edits are excluded and untouched).
  --skip-checks    Skip typecheck and i18n checks inside the isolated build worktree.
  --prepare-only   Create and verify the isolated detached worktree for the target SHA, then exit without building artifacts.
  --version <v>    Override APP_VERSION.
  --marker <text>  Require an additional marker string in built server bundles (repeatable).
EOF
}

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
  local required=""
  if [[ -f "$ROOT/package.json" ]]; then
    required=$(sed -nE 's/.*"node"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' "$ROOT/package.json" | head -1)
  fi
  local found
  if found=$(command -v node 2>/dev/null); then
    if [[ -z "$required" ]] || [[ "$("$found" -p 'process.versions.node' 2>/dev/null || true)" == "$required" ]]; then
      dirname "$found"
      return 0
    fi
  fi
  local vp_root="$HOME/.local/share/vite-plus/js_runtime/node"
  if [[ -d "$vp_root" ]]; then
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
  if [[ -n "${found:-}" ]]; then
    dirname "$found"
    return 0
  fi
  return 1
}

mode="build"
merge_upstream=0
no_pull=0
sync_remote=""
sync_branch=""
run_checks=1
ignore_dirty=0
prepare_only=0
target_ref=""
app_version=""
markers=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --sync | --no-build)
      mode="sync"
      ;;
    --upstream)
      merge_upstream=1
      ;;
    --no-pull)
      no_pull=1
      ;;
    --remote | --branch)
      [[ $# -ge 2 && -n "$2" && "$2" != -* ]] || { echo "missing value for $1" >&2; exit 2; }
      if [[ "$1" == "--remote" ]]; then
        sync_remote=$2
      else
        sync_branch=$2
      fi
      shift
      ;;
    --ref)
      [[ $# -ge 2 && -n "$2" && "$2" != -* ]] || { echo "missing value for --ref" >&2; exit 2; }
      target_ref=$2
      shift
      ;;
    --ignore-dirty)
      ignore_dirty=1
      ;;
    --skip-checks)
      run_checks=0
      ;;
    --prepare-only)
      prepare_only=1
      ;;
    --version)
      [[ $# -ge 2 && -n "$2" && "$2" != -* ]] || { echo "missing value for --version" >&2; exit 2; }
      app_version=$2
      shift
      ;;
    --marker)
      [[ $# -ge 2 && -n "$2" && "$2" != -* ]] || { echo "missing value for --marker" >&2; exit 2; }
      markers+=("$2")
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "unknown option: $1" >&2
      exit 2
      ;;
  esac
  shift
done

if [[ "$mode" == "sync" ]]; then
  if [[ -n "$target_ref" || -n "$app_version" || ${#markers[@]} -gt 0 ||
        $prepare_only -eq 1 || $no_pull -eq 1 || $ignore_dirty -eq 1 || $run_checks -eq 0 ]]; then
    echo "--sync cannot be combined with build options" >&2
    exit 2
  fi
  if [[ -n "$sync_remote" && -z "$sync_branch" || -z "$sync_remote" && -n "$sync_branch" ]]; then
    echo "--remote and --branch must be supplied together" >&2
    exit 2
  fi
elif [[ $merge_upstream -eq 1 || -n "$sync_remote" || -n "$sync_branch" ]]; then
  echo "--upstream, --remote and --branch require --sync" >&2
  exit 2
fi

cd "$ROOT"
NODE_BIN=$(resolve_node_bin || true)
export PATH="${NODE_BIN:+$NODE_BIN:}$HOME/.local/share/vite-plus/bin:$PATH"
export TMPDIR=${TMPDIR:-/tmp}
export ENRICHED_MARKDOWN_ENABLE_CODE_HIGHLIGHT=0
export ENRICHED_MARKDOWN_ENABLE_MATH=0
export CI=1

log() { printf '\033[1;36m[release]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[release]\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31m[release] FAILED:\033[0m %s\n' "$*" >&2; exit 1; }

work=$(mktemp -d "$TMPDIR/t3-fork-release.XXXXXXXX")
build_wt=""
staging_out=""
merge_owned=0

cleanup_worktree() {
  if [[ -n "$build_wt" && -e "$build_wt" ]]; then
    git -C "$ROOT" worktree remove --force "$build_wt" || return 1
    build_wt=""
  fi
}

on_exit() {
  local rc=$?
  if [[ $merge_owned -eq 1 ]] && git -C "$ROOT" rev-parse -q --verify MERGE_HEAD >/dev/null; then
    git -C "$ROOT" merge --abort || warn "could not abort the merge in $ROOT"
  fi
  if [[ -n "$staging_out" && -e "$staging_out" ]]; then
    rm -rf -- "$staging_out"
    staging_out=""
  fi
  if ! cleanup_worktree; then
    warn "could not remove the isolated worktree at $build_wt"
    rc=1
  fi
  if [[ $rc -ne 0 ]]; then
    warn "logs kept in $work"
  else
    rm -rf -- "$work"
  fi
  exit "$rc"
}
trap on_exit EXIT

run_logged() {
  local name=$1
  shift
  if ! "$@" >"$work/$name.log" 2>&1 </dev/null; then
    tail -40 "$work/$name.log" >&2
    die "$name (full log: $work/$name.log)"
  fi
}

check_git_state() {
  local marker
  for marker in MERGE_HEAD REBASE_HEAD CHERRY_PICK_HEAD; do
    [[ ! -e "$(git -C "$ROOT" rev-parse --git-path "$marker")" ]] || die "a $marker operation is in progress"
  done
  [[ -z "$(git -C "$ROOT" diff --name-only --diff-filter=U)" ]] || die "unresolved conflicts in the checkout"
}

check_node_version() {
  local repo_dir=$1
  command -v node >/dev/null 2>&1 || die "node not found; set NODE_BIN or add node to PATH"
  local actual expected
  actual=$(node -p 'process.versions.node')
  expected=$(node -p 'require(process.argv[1]).engines.node' "$repo_dir/package.json")
  [[ "$actual" == "$expected" ]] || die "node $expected is required (found $actual)"
}

write_catalog_merger() {
  cat >"$work/merge_catalog.py" <<'PY'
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
    missing = object()
    merged, conflicts = {}, []
    for key in dict.fromkeys([*ours, *theirs, *base]):
        original = base.get(key, missing)
        local = ours.get(key, missing)
        incoming = theirs.get(key, missing)
        if local == incoming or incoming == original:
            value = local
        elif local == original:
            value = incoming
        else:
            conflicts.append(key)
            continue
        if value is not missing:
            merged[key] = value
    if conflicts:
        print(f"  {path}: {len(conflicts)} conflicting entries, e.g. {conflicts[:3]}"); failed = True; continue
    seg_ours, seg_theirs = segments(raw_ours), segments(raw_theirs)
    parts = []
    for k, v in merged.items():
        for seg in (seg_ours, seg_theirs):
            if k in seg and seg[k][0] == v: parts.append(seg[k][1]); break
        else:
            parts.append("\n".join(json.dumps({k: v}, ensure_ascii=False, indent=2).split("\n")[1:-1]))
    text = "{\n" + ",\n".join(parts) + "\n}\n"
    assert json.loads(text) == merged
    with open(path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)
    subprocess.run(["git", "add", "--", path], check=True)
    print(f"  {path}: resolved ({len(ours)} ours, {len(theirs)} theirs -> {len(merged)})")
sys.exit(1 if failed else 0)
PY
}

resolve_catalogs() {
  local catalogs=()
  local entry
  git diff --name-only --diff-filter=U -z > "$work/unmerged"
  while IFS= read -r -d '' entry; do
    [[ "$entry" =~ $CATALOG_RE ]] && catalogs+=("$entry")
  done < "$work/unmerged"
  if [[ ${#catalogs[@]} -gt 0 ]]; then
    python3 -I "$work/merge_catalog.py" "${catalogs[@]}"
  fi
}

run_sync() {
  check_git_state
  local current_branch remote source upstream
  current_branch=$(git symbolic-ref --quiet --short HEAD) || die "sync requires a checked-out branch"
  if [[ -n "$sync_remote" ]]; then
    remote=$sync_remote
    source=refs/heads/$sync_branch
    git remote get-url -- "$remote" >/dev/null || die "unknown remote '$remote'"
    git check-ref-format "$source" || die "invalid remote branch '$sync_branch'"
  else
    upstream=$(git rev-parse --symbolic-full-name '@{upstream}') \
      || die "configure the branch upstream or pass --remote and --branch"
    remote=$(git config --get "branch.$current_branch.remote")
    source=$(git config --get "branch.$current_branch.merge")
  fi
  [[ -z "$(git status --porcelain)" ]] || die "sync requires a clean checkout; commit or move uncommitted work first"
  check_node_version "$ROOT"
  write_catalog_merger

  local start_head merged_any=0
  start_head=$(git rev-parse HEAD)
  log "sync starting at $(git log -1 --format='%h %s')"

  merge_ref() {
    local ref=$1 label=$2
    if git merge-base --is-ancestor "$ref" HEAD; then
      log "$label: already merged"
      return
    fi
    if git merge-base --is-ancestor HEAD "$ref"; then
      git merge -q --ff-only "$ref"
      log "$label: fast-forwarded"
      merged_any=1
      return
    fi
    log "$label: merging $(git rev-list --count HEAD.."$ref") commits"
    merge_owned=1
    if ! git -c merge.renameLimit=20000 merge --no-ff --no-commit "$ref" >"$work/merge.log" 2>&1; then
      if ! git rev-parse -q --verify MERGE_HEAD >/dev/null; then
        tail -40 "$work/merge.log" >&2
        die "$label: merge could not start"
      fi
      local left
      resolve_catalogs || true
      left=$(git diff --name-only --diff-filter=U)
      if [[ -n "$left" ]]; then
        printf '%s\n' "$left" | sed 's/^/    /' >&2
        merge_owned=0
        die "$label: resolve the unmerged files and commit, or run git merge --abort"
      fi
    fi
    run_logged merge-commit git commit -q -m "Merge $label into $current_branch"
    merge_owned=0
    log "$label: merged as $(git rev-parse --short HEAD)"
    merged_any=1
  }

  if [[ "$remote" == "." ]]; then
    merge_ref "$upstream" "$upstream"
  else
    git fetch -q --no-tags -- "$remote" "$source"
    merge_ref FETCH_HEAD "$remote/${source#refs/heads/}"
  fi
  if [[ $merge_upstream -eq 1 ]]; then
    git fetch -q "$UPSTREAM_URL" main
    merge_ref FETCH_HEAD "upstream/main ($(git rev-parse --short FETCH_HEAD))"
  fi

  log "installing dependencies"
  run_logged dependencies vp i -- --registry="$REGISTRY"

  if [[ $merged_any -eq 1 ]] && ! vp run i18n:check >"$work/i18n-check.log" 2>&1 </dev/null; then
    log "regenerating translation catalogs"
    local app
    for app in web mobile desktop; do
      (cd "apps/$app" && run_logged "i18n-$app" vp run i18n:generate)
    done
    vp fmt apps/web/src/i18n/translations apps/mobile/src/i18n/translations apps/desktop/src/i18n/translations >/dev/null 2>&1
    run_logged i18n-check vp run i18n:check
    git add apps/web/src/i18n/translations apps/mobile/src/i18n/translations apps/desktop/src/i18n/translations
    run_logged i18n-commit git commit -q -m "i18n: regenerate catalogs after the merge"
    log "catalogs regenerated as $(git rev-parse --short HEAD)"
  fi

  log "sync complete"
  echo "  branch: $(git status -sb | head -1 | sed 's/^## //')"
  if [[ "$(git rev-parse HEAD)" != "$start_head" ]]; then
    echo "  new local commits (not pushed):"
    git log --format='    %h %s' "$start_head"..HEAD --first-parent
  fi
}

publish_latest_release() {
  local stage_dir=$1 final_dir=$2
  local release_root="$ROOT/release"
  local prev_backup=""
  if [[ -e "$final_dir" ]]; then
    prev_backup=$(mktemp -d "$release_root/.windows-x64-previous.XXXXXXXX")
    mv -- "$final_dir" "$prev_backup/old"
  fi
  if ! mv -- "$stage_dir" "$final_dir"; then
    if [[ -n "$prev_backup" && -e "$prev_backup/old" ]]; then
      mv -- "$prev_backup/old" "$final_dir" || warn "could not restore previous release at $final_dir"
      rm -rf -- "$prev_backup"
    fi
    die "failed to publish release to $final_dir"
  fi
  staging_out=""
  if [[ -n "$prev_backup" && -e "$prev_backup" ]]; then
    rm -rf -- "$prev_backup"
  fi

  local entry base
  shopt -s nullglob dotglob
  for entry in "$release_root"/*; do
    [[ "$entry" == "$final_dir" ]] && continue
    base=$(basename "$entry")
    case "$base" in
      windows-x64-* | .windows-x64-staging.* | .windows-x64-previous.* | T3-Code-*-x64.exe | T3-Code-*-x64.exe.blockmap | builder-debug.yml | nightly.yml)
        rm -rf -- "$entry"
        ;;
    esac
  done
  shopt -u nullglob dotglob
}

run_build() {
  check_git_state
  local ref_spec=${target_ref:-HEAD}
  local build_sha
  build_sha=$(git -C "$ROOT" rev-parse --verify "${ref_spec}^{commit}") \
    || die "target revision '$ref_spec' is not a valid commit"
  local current_branch
  current_branch=$(git -C "$ROOT" rev-parse --abbrev-ref HEAD)

  if [[ -z "$target_ref" ]]; then
    [[ "$current_branch" == "$BRANCH" ]] || die "checkout is not on $BRANCH (pass --ref <commit> to build a specific SHA)"
    if [[ -n "$(git -C "$ROOT" status --porcelain)" && $ignore_dirty -eq 0 ]]; then
      die "checkout has uncommitted changes; isolated builds only package committed SHAs (commit first or pass --ignore-dirty to build $build_sha without touching your working tree)"
    fi
  fi

  build_wt="$work/worktree"
  log "creating isolated detached worktree at $build_sha"
  run_logged worktree-add git -C "$ROOT" worktree add --detach "$build_wt" "$build_sha"
  local wt_head
  wt_head=$(git -C "$build_wt" rev-parse HEAD)
  [[ "$wt_head" == "$build_sha" ]] || die "worktree HEAD mismatch ($wt_head != $build_sha)"

  if [[ $prepare_only -eq 1 ]]; then
    log "isolated worktree ready for $build_sha"
    echo "  commit: $build_sha"
    echo "  worktree: $build_wt"
    return 0
  fi

  check_node_version "$build_wt"
  cd "$build_wt"

  log "installing dependencies in isolated worktree"
  run_logged dependencies vp i -- --registry="$REGISTRY"

  if [[ $run_checks -eq 1 ]]; then
    log "typechecking contracts, server, web and desktop"
    run_logged typecheck vp run --filter @t3tools/contracts --filter t3 --filter @t3tools/web \
      --filter @t3tools/desktop --concurrency-limit 2 typecheck
    run_logged i18n-final vp run i18n:check
  fi

  if [[ -z "$app_version" ]]; then
    local manifest base day last
    manifest=$(node -p 'require("./apps/desktop/package.json").version')
    base="${manifest%.*}.$(( ${manifest##*.} + 1 ))"
    day=$(date -u +%Y%m%d)
    last=$(find "$ROOT/release" -maxdepth 2 -type f -name "T3-Code-*-nightly.${day}.*-x64.exe" 2>/dev/null \
      | sed -E 's/.*nightly\.[0-9]{8}\.([0-9]+)-x64\.exe$/\1/' | sort -n | tail -1 || true)
    app_version="$base-nightly.$day.$(( ${last:-5464} + 1 ))"
  fi
  export APP_VERSION="$app_version"
  export T3CODE_DESKTOP_UPDATE_REPOSITORY="$UPDATE_REPOSITORY"
  export T3CODE_DESKTOP_REUSE_RESOURCE_MONITOR=true
  markers=("$app_version" "${markers[@]}")

  mkdir -p "$ROOT/release"
  local final_out="$ROOT/release/$RELEASE_DIR_NAME"
  staging_out=$(mktemp -d "$ROOT/release/.windows-x64-staging.XXXXXXXX")
  chmod 755 "$staging_out"
  local out="$staging_out"
  log "building $app_version ($build_sha) into ${final_out#"$ROOT"/}"

  log "1/5 server and web bundle"
  run_logged server-build vp run --filter t3 build
  [[ -s apps/server/dist/client/index.html ]] || die "client bundle missing"

  log "2/5 Linux single executable"
  rm -rf apps/server/dist-exe
  run_logged sea-build node apps/server/scripts/cli.ts build-exe --verbose
  [[ -s apps/server/dist-exe/t3 ]] || die "single executable missing"

  log "3/5 resource monitor (linux-x64)"
  run_logged cargo cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml \
    --target x86_64-unknown-linux-gnu
  mkdir -p "$out/resource-monitor/linux-x64" "$out/runtime"
  cp native/resource-monitor/target/x86_64-unknown-linux-gnu/release/t3-resource-monitor "$out/resource-monitor/linux-x64/"

  log "4/5 WSL runtime archive"
  run_logged cli-archive node scripts/build-cli-archive.ts --platform linux --arch x64 --version "$app_version" \
    --resource-monitor-dir "$out/resource-monitor" --output-dir "$out/runtime"
  local runtime="$out/runtime/t3-$app_version-linux-x64.tar.gz"
  [[ -s "$runtime" ]] || die "runtime archive missing"

  log "5/5 Windows installer"
  local win_monitor_rel="native/resource-monitor/target/x86_64-pc-windows-msvc/release/t3-resource-monitor.exe"
  [[ -s "$ROOT/$win_monitor_rel" ]] || die "cached Windows resource monitor missing at $ROOT/$win_monitor_rel"
  mkdir -p "$(dirname "$build_wt/$win_monitor_rel")"
  cp "$ROOT/$win_monitor_rel" "$build_wt/$win_monitor_rel"
  run_logged desktop-build node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64 \
    --build-version "$app_version" --wsl-runtime "$runtime" --output-dir "$out"
  local installer="$out/T3-Code-$app_version-x64.exe"
  [[ -s "$installer" && -s "$out/nightly.yml" && -s "$installer.blockmap" ]] || die "installer output missing"
  cp "$work"/{server-build,sea-build,cli-archive,desktop-build}.log "$out/"

  log "verifying the installer"
  local seven_zip res sea asar_js marker
  seven_zip=$(find "$HOME/.cache/electron-builder" -path '*7zip*' -name 7zz -type f | head -1)
  [[ -x "$seven_zip" ]] || die "7zz not found under ~/.cache/electron-builder"
  "$seven_zip" e -y -o"$work/nsis" "$installer" "\$PLUGINSDIR/app-64.7z" >/dev/null
  "$seven_zip" x -y -o"$work/app" "$work/nsis/app-64.7z" >/dev/null
  res="$work/app/resources"
  if ! grep -Fq "owner: ${UPDATE_REPOSITORY%/*}" "$res/app-update.yml" ||
     ! grep -Fq "repo: ${UPDATE_REPOSITORY#*/}" "$res/app-update.yml"; then
    die "update feed is not $UPDATE_REPOSITORY"
  fi
  cmp -s "$res/wsl-runtime.tar.gz" "$runtime" || die "embedded WSL runtime differs from the archive built"
  mkdir -p "$work/rt" && tar -xzf "$runtime" -C "$work/rt"
  sea=$(find "$work/rt" -type f -name t3 | head -1)
  asar_js=$(find node_modules/.pnpm -path '*@electron+asar@*/node_modules/@electron/asar/lib/asar.js' | head -1)
  node -e "require(process.argv[1]).extractAll(process.argv[2], process.argv[3])" "$build_wt/$asar_js" "$res/server.asar" "$work/asar"
  for marker in "${markers[@]}"; do
    grep -qaF -- "$marker" "$sea" || die "WSL backend lacks \"$marker\""
    grep -qlF -- "$marker" "$work"/asar/apps/server/dist/*.mjs "$work"/asar/apps/server/dist/client/assets/*.js \
      || die "Windows backend lacks \"$marker\""
  done
  python3 -I - "$out/nightly.yml" "$installer" <<'PY' || die "nightly.yml does not match the installer"
import base64, hashlib, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    text = fh.read()
with open(sys.argv[2], "rb") as fh:
    data = fh.read()
assert f"sha512: {base64.b64encode(hashlib.sha512(data).digest()).decode()}" in text
assert f"size: {len(data)}" in text
PY
  run_logged smoke node scripts/smoke-cli-archive.ts --archive "$runtime" --expect-version "$app_version"
  grep -q 'Validated Windows payload' "$out/desktop-build.log" || die "payload validation missing from the build log"

  python3 -I - "$out/build-manifest.json" "$app_version" "$build_sha" "$current_branch" "$UPDATE_REPOSITORY" "$installer" "$runtime" "$out/nightly.yml" <<'PY'
import hashlib, json, os, sys
manifest_path, version, sha, branch, repo, installer, runtime, nightly = sys.argv[1:]
def digest(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return {"file": os.path.basename(path), "size": os.path.getsize(path), "sha256": h.hexdigest()}
payload = {
    "version": version,
    "commitSha": sha,
    "branch": branch,
    "updateRepository": repo,
    "artifacts": {
        "installer": digest(installer),
        "wslRuntime": digest(runtime),
        "updateManifest": digest(nightly),
    },
}
with open(manifest_path, "w", encoding="utf-8", newline="\n") as fh:
    json.dump(payload, fh, indent=2)
    fh.write("\n")
PY

  publish_latest_release "$staging_out" "$final_out"
  out="$final_out"
  installer="$out/T3-Code-$app_version-x64.exe"

  local installer_sha256
  installer_sha256=$(python3 -I - "$installer" <<'PY'
import hashlib, sys
h = hashlib.sha256()
with open(sys.argv[1], "rb") as fh:
    for chunk in iter(lambda: fh.read(65536), b""):
        h.update(chunk)
print(h.hexdigest())
PY
  )
  log "DONE $app_version ($build_sha)"
  echo "  installer: $installer"
  echo "  manifest:  $out/build-manifest.json"
  echo "  size:      $(du -h "$installer" | cut -f1), sha256 $installer_sha256"
}

if [[ "$mode" == "sync" ]]; then
  run_sync
else
  run_build
fi
