#!/bin/sh

set -eu

test_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd) || exit 1
repo_root=$(CDPATH='' cd -- "$test_dir/.." && pwd) || exit 1
install=$repo_root/scripts/install-skills

tmpdir=$(mktemp -d) || exit 1
trap 'rm -rf "$tmpdir"' EXIT
err=$tmpdir/stderr.txt

fail_test() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

# expect_link <link> <target>: <link> is a symlink whose target is exactly <target>.
expect_link() {
  [ -L "$1" ] || fail_test "$1 is not a symlink"
  [ "$(readlink "$1")" = "$2" ] || fail_test "$1 points to $(readlink "$1"), want $2"
}

skills=$(find "$repo_root/packages" -name node_modules -prune -o -type f -name SKILL.md -print)
[ -n "$skills" ] || fail_test 'no skills found'

printf 'a. the repository skills pass validation\n'
"$install" --check 2> "$err" || fail_test "a: $(cat "$err")"

printf 'b. links every skill into both roots as a directory link\n'
home=$tmpdir/b
env HOME="$home" "$install" > /dev/null || fail_test 'b: install failed'
for root in "$home/.agents/skills" "$home/.claude/skills"; do
  for skill_md in $skills; do
    skill=$(dirname "$skill_md")
    expect_link "$root/$(basename "$skill")" "$skill"
    [ ! -L "$root/$(basename "$skill")/SKILL.md" ] || fail_test "b: $skill/SKILL.md is a file link"
  done
  [ "$(find "$root" -mindepth 1 | wc -l)" -eq "$(printf '%s\n' "$skills" | wc -l)" ] \
    || fail_test "b: $root has entries other than the skills"
done

printf 'c. is idempotent\n'
out=$(env HOME="$home" "$install") || fail_test 'c: second install failed'
[ -z "$out" ] || fail_test "c: second install changed something: $out"

printf 'd. replaces links from another checkout and keeps unrelated entries\n'
home=$tmpdir/d
mkdir -p "$home/.agents/skills/unrelated" "$home/.claude/skills"
# The first link is this checkout's layout before babysit moved into a package
# directory; the second comes from another checkout.
ln -s "$repo_root/packages/babysit" "$home/.agents/skills/babysit"
ln -s "$tmpdir/old-checkout/babysit" "$home/.claude/skills/babysit"
env HOME="$home" "$install" > /dev/null || fail_test 'd: install failed'
expect_link "$home/.agents/skills/babysit" "$repo_root/packages/babysit/babysit"
expect_link "$home/.claude/skills/babysit" "$repo_root/packages/babysit/babysit"
[ -d "$home/.agents/skills/unrelated" ] || fail_test 'd: unrelated skill removed'

printf 'e. refuses to replace a real directory but links the rest\n'
home=$tmpdir/e
mkdir -p "$home/.agents/skills/babysit"
if env HOME="$home" "$install" > /dev/null 2>&1; then fail_test 'e: install succeeded'; fi
[ ! -L "$home/.agents/skills/babysit" ] || fail_test 'e: real directory replaced'
expect_link "$home/.claude/skills/babysit" "$repo_root/packages/babysit/babysit"
expect_link "$home/.agents/skills/issue-flow" "$repo_root/packages/issue-flow"

printf 'f. removes stale links into this checkout only\n'
home=$tmpdir/f
mkdir -p "$home/.agents/skills"
ln -s "$repo_root/skills/retired" "$home/.agents/skills/retired"
ln -s "$tmpdir/elsewhere/missing" "$home/.agents/skills/foreign"
env HOME="$home" "$install" > /dev/null || fail_test 'f: install failed'
[ ! -L "$home/.agents/skills/retired" ] || fail_test 'f: stale link kept'
[ -L "$home/.agents/skills/foreign" ] || fail_test 'f: foreign link removed'

printf 'g. invalid layouts fail validation and link nothing\n'
# fixture <case>: a checkout with this script and one valid skill, in $fixture.
fixture() {
  fixture=$tmpdir/fixture-$1
  mkdir -p "$fixture/scripts" "$fixture/packages/good"
  cp "$install" "$fixture/scripts/install-skills"
  frontmatter good 'name: good\ndescription: d'
}
# frontmatter <dir> <fields>: writes a SKILL.md with <fields> (printf format)
# as its frontmatter into <dir> under the fixture.
frontmatter() {
  mkdir -p "$fixture/packages/$1"
  # shellcheck disable=SC2059
  printf -- "---\n$2\n---\n" > "$fixture/packages/$1/SKILL.md"
}
# skill <dir> <name>: writes a SKILL.md declaring <name> into <dir> under the fixture.
skill() {
  frontmatter "$1" "name: $2\ndescription: d"
}
# repeat <count> <text>: prints <text> <count> times.
repeat() {
  awk -v n="$1" -v s="$2" 'BEGIN { for (i = 0; i < n; i++) printf "%s", s }'
}
# expect_invalid <case> <message>: validation and install fail with <message>.
expect_invalid() {
  if "$fixture/scripts/install-skills" --check 2> "$err"; then fail_test "g/$1: --check succeeded"; fi
  grep -q "$2" "$err" || fail_test "g/$1: missing '$2' in: $(cat "$err")"
  home=$tmpdir/home-$1
  if env HOME="$home" "$fixture/scripts/install-skills" > /dev/null 2>&1; then
    fail_test "g/$1: install succeeded"
  fi
  [ ! -e "$home/.agents/skills/good" ] || fail_test "g/$1: linked despite problems"
}

fixture mismatch && skill mismatch other
expect_invalid mismatch "frontmatter name 'other' must match the directory name 'mismatch'"
fixture bad-name && skill Bad--Name Bad--Name
expect_invalid bad-name "name 'Bad--Name' must be 1-64 characters"
fixture duplicate && skill family/good good
expect_invalid duplicate "another skill is also named 'good'"
fixture package-json && printf '{}\n' > "$fixture/packages/good/package.json"
expect_invalid package-json 'contains package.json'
fixture node-modules && mkdir -p "$fixture/packages/good/node_modules"
expect_invalid node-modules 'contains node_modules'
fixture nested && skill good/inner inner
expect_invalid nested 'contains inner/SKILL.md'
fixture no-description && frontmatter good 'name: good'
expect_invalid no-description 'frontmatter has no description'
fixture empty-description && frontmatter good 'name: good\ndescription: ""'
expect_invalid empty-description 'description must not be empty'
fixture long-description && frontmatter good "name: good\ndescription: $(repeat 1025 a)"
expect_invalid long-description 'description is 1025 characters; the limit is 1024'
fixture long-block && frontmatter good "name: good\ndescription: >-\n  $(repeat 1000 a)\n  $(repeat 24 a)"
expect_invalid long-block 'description is 1025 characters; the limit is 1024'
fixture angle-brackets && frontmatter good 'name: good\ndescription: Use for <tag> output.'
expect_invalid angle-brackets 'description must not contain < or >'

printf 'h. descriptions up to the limit pass, counted in characters\n'
fixture limit && frontmatter good "name: good\ndescription: $(repeat 1024 é)"
"$fixture/scripts/install-skills" --check 2> "$err" || fail_test "h/limit: $(cat "$err")"
fixture block && frontmatter good "name: good\ndescription: |\n  $(repeat 1000 a)\n\n  $(repeat 22 a)\nlicense: MIT"
"$fixture/scripts/install-skills" --check 2> "$err" || fail_test "h/block: $(cat "$err")"

printf 'i. skills nested in a package directory are found\n'
fixture family && skill family/member member && printf '{}\n' > "$fixture/packages/family/package.json"
"$fixture/scripts/install-skills" --check 2> "$err" || fail_test "i: $(cat "$err")"
home=$tmpdir/i
env HOME="$home" "$fixture/scripts/install-skills" > /dev/null || fail_test 'i: install failed'
expect_link "$home/.agents/skills/member" "$fixture/packages/family/member"

printf 'ok\n'
