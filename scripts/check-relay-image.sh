#!/usr/bin/env bash
# Release check: the PUBLIC relay image exists in ghcr at <tag> and its version label equals the tag.
#   bash scripts/check-relay-image.sh <X.Y.Z | vX.Y.Z>
# It asks the registry anonymously (a pull token, then the tag's manifest; an index is narrowed to linux/amd64; then the config blob's
# org.opencontainers.image.version label, which .github/workflows/relay-image.yml sets to the plain X.Y.Z). A missing tag or an
# unreachable registry is retried until the timeout; a label that differs is final (the workflow never overwrites a tag).
# Exit 0: present and matching. Exit 1: a failure, said in the last line ("FAIL <tag>: <which part>"). Exit 2: bad usage.
# Needs curl, python3 (standard library only) and bash 3.2+; no GNU-only tools.
# Env: CHECK_RELAY_IMAGE_REGISTRY (https://ghcr.io), CHECK_RELAY_IMAGE_OWNER (else GITHUB_REPOSITORY_OWNER, else the owner in this
# checkout's origin URL) and CHECK_RELAY_IMAGE_NAME (the workflow's image path ghcr.io/<owner, lower case>/talos-relay), CHECK_RELAY_IMAGE_TIMEOUT_S (600), CHECK_RELAY_IMAGE_INTERVAL_S (20).
set -u

registry="${CHECK_RELAY_IMAGE_REGISTRY:-https://ghcr.io}"
owner="${CHECK_RELAY_IMAGE_OWNER:-${GITHUB_REPOSITORY_OWNER:-}}"
if [ -z "$owner" ]; then # by hand: the owner of this checkout's origin, as the workflow's github.repository_owner
  owner="$(git config --get remote.origin.url 2>/dev/null | sed -nE 's#^(https?://([^@/]+@)?[^/]+/|ssh://([^@/]+@)?[^/]+/|git@[^:]+:)([^/]+)/.*#\4#p')"
  case "$owner" in */* | *:*) owner="" ;; esac
fi
owner="$(printf '%s' "$owner" | tr '[:upper:]' '[:lower:]')"
name="${CHECK_RELAY_IMAGE_NAME:-talos-relay}"
timeout_s="${CHECK_RELAY_IMAGE_TIMEOUT_S-600}"
interval_s="${CHECK_RELAY_IMAGE_INTERVAL_S-20}"
label_key="org.opencontainers.image.version"

version="${1:-}"
version="${version#v}"
if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "usage: check-relay-image.sh <X.Y.Z or vX.Y.Z>" >&2
  exit 2
fi
for secs in "$timeout_s" "$interval_s"; do
  case "$secs" in *[!0-9]* | '')
    echo "usage: CHECK_RELAY_IMAGE_TIMEOUT_S and CHECK_RELAY_IMAGE_INTERVAL_S must be whole seconds (got '$timeout_s' and '$interval_s')" >&2
    exit 2
    ;;
  esac
done
timeout_s=$((10#$timeout_s))
interval_s=$((10#$interval_s))
[ -n "$owner" ] || { echo "FAIL $version: no image owner (set CHECK_RELAY_IMAGE_OWNER)" >&2; exit 2; }
command -v curl >/dev/null 2>&1 || { echo "FAIL $version: curl is not installed" >&2; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "FAIL $version: python3 is not installed" >&2; exit 1; }
python3 -c '' >/dev/null 2>&1 || { echo "FAIL $version: python3 does not run (a stub that asks to install the tools?)" >&2; exit 1; }

work="$(mktemp -d "${TMPDIR:-/tmp}/check-relay-image.XXXXXX")" || exit 1
trap 'rm -rf "$work"' EXIT
image="$owner/$name"
reason=""
start=$SECONDS

# get <url> <out file> [accept]: the http status on stdout; 000 when curl failed (nothing answered, or the body was cut short).
# One call never runs past the time left (at least 1 s, at most 30 s), so the whole run ends near the timeout.
get() {
  local left mt out
  left=$((timeout_s - (SECONDS - start)))
  mt=30
  [ "$left" -ge 30 ] || mt=$left
  [ "$mt" -ge 1 ] || mt=1
  local args=(-sS -L --max-time "$mt" -o "$2")
  [ -z "${token:-}" ] || args+=(-H "Authorization: Bearer $token")
  [ -z "${3:-}" ] || args+=(-H "Accept: $3")
  out="$(curl "${args[@]}" -w '%{http_code}' "$1" 2>"$work/curl-err")" || { echo 000; return; }
  echo "$out"
}

# attempt: 0 = all good; 10 = label differs (final); 11 = retry later. Sets $reason.
attempt() {
  token=""
  local code
  code="$(get "$registry/token?scope=repository:$image:pull" "$work/token.json")"
  [ "$code" = 200 ] || { reason="could not get an anonymous pull token from $registry (http $code) $(head -c 200 "$work/curl-err")"; return 11; }
  token="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("token",""))' "$work/token.json" 2>/dev/null)"
  [ -n "$token" ] || { reason="the token answer from $registry holds no token"; return 11; }

  local accept="application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json,application/vnd.oci.image.manifest.v1+json,application/vnd.docker.distribution.manifest.v2+json"
  code="$(get "$registry/v2/$image/manifests/$version" "$work/m.json" "$accept")"
  [ "$code" = 200 ] || { reason="image $image:$version not found in $registry (manifest http $code)"; return 11; }

  # An index names one manifest per platform: take linux/amd64. A plain manifest names its config directly.
  local pick='
import json, sys
m = json.load(open(sys.argv[1]))
if "manifests" in m:
    for e in m["manifests"]:
        p = e.get("platform") or {}
        if p.get("os") == "linux" and p.get("architecture") == "amd64":
            print("manifest " + e["digest"]); break
elif "config" in m:
    print("config " + m["config"]["digest"])
'
  local kind digest
  read -r kind digest <<EOF2
$(python3 -c "$pick" "$work/m.json" 2>/dev/null)
EOF2
  if [ "$kind" = manifest ]; then
    code="$(get "$registry/v2/$image/manifests/$digest" "$work/m2.json" "$accept")"
    [ "$code" = 200 ] || { reason="the linux/amd64 manifest $digest of $image:$version could not be read (http $code)"; return 11; }
    read -r kind digest <<EOF2
$(python3 -c "$pick" "$work/m2.json" 2>/dev/null)
EOF2
  fi
  [ "$kind" = config ] || { reason="$image:$version has no linux/amd64 image"; return 11; }

  code="$(get "$registry/v2/$image/blobs/$digest" "$work/cfg.json")"
  [ "$code" = 200 ] || { reason="the config blob $digest of $image:$version could not be read (http $code)"; return 11; }
  # Exit 3 from the reader: the blob is not JSON (cut short, or an error page). That is retried, never read as "no label".
  found="$(python3 -c '
import json, sys
try:
    d = json.load(open(sys.argv[1]))
    print(((d.get("config") or {}).get("Labels") or {}).get(sys.argv[2], ""))
except Exception:
    sys.exit(3)
' "$work/cfg.json" "$label_key" 2>/dev/null)" || { reason="the config blob $digest of $image:$version is not JSON"; return 11; }
  if [ "$found" != "$version" ]; then
    reason="label $label_key of $image:$version is '${found:-<none>}', expected '$version'"
    return 10
  fi
  return 0
}

echo "check-relay-image: looking for $registry/$image:$version (up to ${timeout_s}s, every ${interval_s}s)"
n=0
while :; do
  n=$((n + 1))
  attempt
  rc=$?
  if [ "$rc" = 0 ]; then
    echo "OK $version: $image:$version is public and its $label_key label is $version (poll $n)"
    exit 0
  fi
  if [ "$rc" = 10 ]; then
    echo "FAIL $version: $reason" >&2
    exit 1
  fi
  left=$((timeout_s - (SECONDS - start)))
  if [ "$left" -le 0 ]; then
    echo "FAIL $version: $reason; gave up after $((SECONDS - start))s (limit ${timeout_s}s) and $n polls" >&2
    exit 1
  fi
  echo "poll $n: $reason; trying again in ${interval_s}s"
  [ "$interval_s" -le "$left" ] && sleep "$interval_s" || sleep "$left"
done
