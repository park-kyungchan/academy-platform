#!/usr/bin/env bash
# Install the Academy skills of content/skills/ into a skills directory, from a manifest that is checked first.
#   scripts/install-content.sh --check                 content/SHA256SUMS against content/: every listed file matches and every
#                                                      file under content/skills/ is listed; exit 0, or 1 with the drift on stderr
#   scripts/install-content.sh --write-sums            regenerate content/SHA256SUMS from content/skills/ (a source edit, not an effect)
#   scripts/install-content.sh [install] [--target <dir>] [--sync-links]
#                                                      install the verified skills atomically into <dir> (default /root/.agents/skills)
# Model: lifecycle-platform/scripts/install-content.sh. The file list is content/SHA256SUMS (no fixed skill list), and the installer
# owns only the skill directories that list names: a skill directory it never installed is not touched. The names it installed are
# kept in <dir>/.academy-content-paths; a name that list holds and the new manifest drops (a retired skill) is removed with the swap.
# Order, so that a failure never leaves a half-installed tree: verify content/ against its manifest; copy to a staging directory beside
# the target and verify it THERE; move each old skill directory aside and move the staged one in; verify the target; on any failure move
# the old directories back. The old directories are removed only after the target verified.
# Symlinks (--sync-links): <dir>/<skill> is linked from ${AP_CLAUDE_SKILLS_DIR} and ${AP_GEMINI_SKILLS_DIR}. Those default to
# /root/.claude/skills and /root/.gemini/config/skills only for the default target; for any other target they are off unless set.
# Only links named like a managed skill are created, updated or (when dangling and retired) removed.
set -euo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR
REPO=$(cd -- "$(dirname -- "$(realpath "$0")")/.." && pwd -P)
SRC=$REPO/content
SUMS=$SRC/SHA256SUMS
DEFAULT_TARGET=/root/.agents/skills
refuse() { echo "refuse: $*" >&2; exit 2; }
drift() { echo "drift: $*" >&2; exit 1; }
there() { [ -e "$1" ] || [ -L "$1" ]; }
name_ok() { [[ "$1" =~ ^academy-[a-z0-9]+(-[a-z0-9]+)*$ ]]; }

# Every regular file under content/skills/, relative to content/, sorted bytewise.
skill_files() { (cd "$SRC" && LC_ALL=C find skills -type f ! -name '.*' | LC_ALL=C sort); }

# check <root> <sums>: every line of <sums> verifies against <root>, and <root>/skills holds no file the list lacks.
verify_tree() { local root=$1 sums=$2 line path listed n=0
  [ -f "$sums" ] || drift "manifest missing: $sums"
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    [[ "$line" =~ ^[0-9a-f]{64}\ \ skills/[A-Za-z0-9._/-]+$ ]] || drift "malformed manifest line: ${line:0:90}"
    path=${line:66}
    case "$path" in *..*|*//*) drift "unsafe path in manifest: $path" ;; esac
    name_ok "$(cut -d/ -f2 <<<"$path")" || drift "manifest names a skill outside academy-*: $path"
    n=$((n+1))
  done < "$sums"
  [ "$n" -gt 0 ] || drift "manifest lists no file"
  (cd "$root" && sha256sum -c --quiet "$sums") >/dev/null 2>&1 || {
    (cd "$root" && sha256sum -c "$sums" 2>&1 | grep -v ': OK$' | head -20 >&2) || true
    drift "a listed file is missing or differs from its checksum"; }
  listed=$(cut -c67- "$sums" | LC_ALL=C sort)
  local actual; actual=$(cd "$root" && LC_ALL=C find skills -type f ! -name '.*' | LC_ALL=C sort)
  if [ "$listed" != "$actual" ]; then
    echo "$actual" | LC_ALL=C comm -13 <(echo "$listed") - | sed 's/^/not covered by the manifest: /' >&2
    echo "$listed" | LC_ALL=C comm -23 - <(echo "$actual") | sed 's/^/listed but absent: /' >&2
    drift "the files under skills/ and the manifest differ"
  fi
  if [ -n "$(cd "$root" && find skills \( -type l -o -name '.*' \) | head -1)" ]; then drift "a link or dot file under skills/"; fi; }

# The skill names of a manifest, one per line.
names_of() { cut -c67- "$1" | cut -d/ -f2 | LC_ALL=C sort -u; }

sync_links_in() { local link_dir=$1 target=$2 name link want entry
  [ -n "$link_dir" ] || return 0
  mkdir -p -- "$link_dir"
  for name in "${new[@]}"; do
    link=$link_dir/$name; want=$target/$name
    if [ -L "$link" ]; then [ "$(readlink -- "$link")" = "$want" ] || ln -sfn -- "$want" "$link"
    elif [ ! -e "$link" ]; then ln -s -- "$want" "$link"; fi
  done
  for name in "${retired[@]:-}"; do
    [ -n "$name" ] || continue
    entry=$link_dir/$name
    if [ -L "$entry" ] && [ ! -e "$entry" ]; then rm -f -- "$entry"; fi
  done; }

mode=install; target=$DEFAULT_TARGET; sync=0; target_given=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --check) mode=check ;;
    --write-sums) mode=write-sums ;;
    install) mode=install ;;
    --sync-links) sync=1 ;;
    --target) [ "$#" -ge 2 ] || refuse "usage: --target <dir>"; target=$2; target_given=1; shift ;;
    *) echo "usage: $0 (--check | --write-sums | [install] [--target <dir>] [--sync-links])" >&2; exit 2 ;;
  esac
  shift
done

case "$mode" in
check)
  verify_tree "$SRC" "$SUMS"
  echo "check ok: files=$(grep -c . "$SUMS") skills=$(names_of "$SUMS" | grep -c .)"
  ;;
write-sums)
  [ -d "$SRC/skills" ] || refuse "content/skills is missing"
  tmp=$(mktemp "$SRC/.sums.XXXXXX"); trap 'rm -f -- "$tmp"' EXIT
  (cd "$SRC" && LC_ALL=C find skills -type f ! -name '.*' -print0 | LC_ALL=C sort -z | xargs -0 sha256sum) > "$tmp"
  mv -- "$tmp" "$SUMS"; trap - EXIT
  verify_tree "$SRC" "$SUMS"
  echo "wrote content/SHA256SUMS files=$(grep -c . "$SUMS")"
  ;;
install)
  target=${target%/}
  [ -n "$target" ] && [ "$target" != "/" ] || refuse "the target must be a directory below /"
  case "$target" in /*) ;; *) refuse "the target must be an absolute path" ;; esac
  verify_tree "$SRC" "$SUMS"
  mapfile -t new < <(names_of "$SUMS")
  prev=(); [ -f "$target/.academy-content-paths" ] && mapfile -t prev < "$target/.academy-content-paths"
  for p in "${prev[@]:-}"; do [ -z "$p" ] || name_ok "$p" || refuse "unexpected name in $target/.academy-content-paths: $p"; done
  # A name the previous install owned and the new manifest no longer lists is retired and removed with the swap.
  retired=(); for p in "${prev[@]:-}"; do [ -n "$p" ] || continue; printf '%s\n' "${new[@]}" | grep -qxF -- "$p" || retired+=("$p"); done
  owned=("${new[@]}" "${retired[@]:-}")
  stamp=$(date -u +%Y%m%dT%H%M%SZ)-$$
  mkdir -p -- "$target"
  stage=$target/.new-$stamp; old=$target/.old-$stamp
  rm -rf -- "$stage"; mkdir -p -- "$stage/skills"
  trap 'rm -rf -- "$stage"' EXIT
  for n in "${new[@]}"; do cp -a -- "$SRC/skills/$n" "$stage/skills/$n"; done
  (verify_tree "$stage" "$SUMS") || refuse "the staged copy does not match"
  moved=(); placed=()
  restore() { local n
    for n in "${placed[@]:-}"; do [ -n "$n" ] && rm -rf -- "$target/$n"; done
    for n in "${moved[@]:-}"; do [ -n "$n" ] && there "$old/$n" && ! there "$target/$n" && mv -- "$old/$n" "$target/$n"; done
    rmdir -- "$old" 2>/dev/null || true; return 0; }
  swap() { local n; mkdir -p -- "$old" || return 1
    for n in "${owned[@]}"; do
      [ -n "$n" ] || continue
      if there "$target/$n"; then mv -- "$target/$n" "$old/$n" || return 1; moved+=("$n"); fi
      if there "$stage/skills/$n"; then mv -- "$stage/skills/$n" "$target/$n" || return 1; placed+=("$n"); fi
    done; }
  verify_target() { local n
    for n in "${new[@]}"; do
      [ -d "$target/$n" ] && [ ! -L "$target/$n" ] || return 1
    done
    # verify_tree reads a root that holds skills/<name>: a copy of what the target now holds is checked, in a subshell so that its exit stays here.
    mkdir -p -- "$stage/view/skills" && for n in "${new[@]}"; do cp -a -- "$target/$n" "$stage/view/skills/$n"; done
    (verify_tree "$stage/view" "$SUMS") >/dev/null 2>&1; }
  if ! swap || ! verify_target || ! printf '%s\n' "${new[@]}" > "$target/.academy-content-paths.tmp" || ! mv -- "$target/.academy-content-paths.tmp" "$target/.academy-content-paths"; then
    restore
    echo "install_failed_restored@$target: the previous skill directories are back" >&2; exit 1
  fi
  rm -rf -- "$old"
  if [ "$sync" -eq 1 ]; then
    if [ "$target_given" -eq 0 ] || [ "$target" = "$DEFAULT_TARGET" ]; then
      claude=${AP_CLAUDE_SKILLS_DIR-/root/.claude/skills}; gemini=${AP_GEMINI_SKILLS_DIR-/root/.gemini/config/skills}
    else
      claude=${AP_CLAUDE_SKILLS_DIR-}; gemini=${AP_GEMINI_SKILLS_DIR-}
    fi
    sync_links_in "${claude%/}" "$target"; sync_links_in "${gemini%/}" "$target"
  fi
  echo "installed skills=${#new[@]} retired=${#retired[@]} files=$(grep -c . "$SUMS") target=$target"
  ;;
esac
