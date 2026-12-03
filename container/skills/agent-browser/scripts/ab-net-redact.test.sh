#!/usr/bin/env bash
# Covers the harness security defect this wrapper closes: raw agent-browser
# network/HAR captures must never reach disk with a live Authorization
# header, cookie, session token, presigned-URL signature, or JWT-shaped
# string still readable — in either capture shape (`network requests`/
# `request --json`, and `network har stop`), and fail-closed (never echo raw
# bytes, never allowlist a body with no allowlist configured) throughout.
#
# `agent-browser` is stubbed via PATH so this runs offline, same pattern as
# smoke-build-identity.test.sh.
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WRAPPER="$SCRIPT_DIR/ab-net-redact.sh"

STUB_BIN="$(mktemp -d)"
WORKDIR="$(mktemp -d)"
cleanup() { rm -rf "$STUB_BIN" "$WORKDIR"; }
trap cleanup EXIT

FAIL=0
pass() { echo "ok - $1"; }
fail() { echo "FAIL - $1"; FAIL=1; }

# --- stub agent-browser: `network requests|request --json ...` prints
#     $STUB_REQUESTS_JSON to stdout; `network har stop <path> ...` writes
#     $STUB_HAR_JSON to <path> (or fails if STUB_HAR_FAIL=1).
cat > "$STUB_BIN/agent-browser" <<'STUB'
#!/usr/bin/env bash
set -u
EMPTY_OBJ='{}'
if [ "${1:-}" = "network" ]; then
  case "${2:-}" in
    requests|request)
      printf '%s' "${STUB_REQUESTS_JSON:-$EMPTY_OBJ}"
      exit "${STUB_REQUESTS_EXIT:-0}"
      ;;
    har)
      if [ "${3:-}" = "stop" ]; then
        OUT="${4:-}"
        if [ "${STUB_HAR_FAIL:-0}" = "1" ]; then
          exit 1
        fi
        printf '%s' "${STUB_HAR_JSON:-$EMPTY_OBJ}" > "$OUT"
        exit 0
      fi
      ;;
  esac
fi
exit 1
STUB
chmod +x "$STUB_BIN/agent-browser"
export PATH="$STUB_BIN:$PATH"

# No install allowlist file exists at the real default path in this sandbox,
# so tests that don't explicitly set AB_NET_REDACT_ALLOW_FILE are exercising
# the true "no config" fail-closed default. Tests that need an allowlisted
# route point at their own fixture file instead.
ALLOW_FILE="$WORKDIR/allow.txt"
printf '/invoices/\n# a comment line\n\n' > "$ALLOW_FILE"

reset_stubs() {
  unset STUB_REQUESTS_JSON STUB_REQUESTS_EXIT STUB_HAR_JSON STUB_HAR_FAIL AB_NET_REDACT_ALLOW_FILE 2>/dev/null || true
}

JWT='eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijklmnopqrstuvwxyz012345'

# 1. Authorization header redacted (requests --json path)
reset_stubs
export STUB_REQUESTS_JSON='[{"url":"https://app.example.com/invoices/forecast","headers":{"Authorization":"Bearer abc.def.ghi","Accept":"application/json"}}]'
OUT="$("$WRAPPER" requests --json 2>/dev/null)"
if echo "$OUT" | grep -q "abc.def.ghi"; then fail "requests: live Authorization header value survived"; else pass "requests: Authorization header redacted"; fi
if echo "$OUT" | grep -q '"Authorization": "\[REDACTED\]"'; then pass "requests: Authorization header marked [REDACTED]"; else fail "requests: Authorization header not marked [REDACTED] ($OUT)"; fi

# 2. Cookie / Set-Cookie / newer credential header names all redacted
reset_stubs
export STUB_REQUESTS_JSON='[{"url":"https://app.example.com/invoices/forecast","headers":{"Cookie":"session=live-secret-value","X-Csrf-Token":"csrf-live-value"},"response":{"headers":{"Set-Cookie":"session=live-secret-value; HttpOnly"}}}]'
OUT="$("$WRAPPER" requests --json 2>/dev/null)"
if echo "$OUT" | grep -q "live-secret-value"; then fail "requests: live cookie value survived"; else pass "requests: Cookie/Set-Cookie redacted"; fi
if echo "$OUT" | grep -q "csrf-live-value"; then fail "requests: X-Csrf-Token value survived"; else pass "requests: X-Csrf-Token header redacted"; fi

# 3. JWT-shaped string in body and in URL
reset_stubs
export AB_NET_REDACT_ALLOW_FILE="$ALLOW_FILE"
export STUB_REQUESTS_JSON="[{\"url\":\"https://app.example.com/invoices/forecast\",\"postData\":\"{\\\"note\\\":\\\"tok $JWT\\\"}\"}]"
OUT="$("$WRAPPER" requests --json 2>/dev/null)"
if echo "$OUT" | grep -qF "$JWT"; then fail "requests: JWT-shaped string in allowlisted body survived"; else pass "requests: JWT-shaped string in body redacted"; fi

reset_stubs
export STUB_REQUESTS_JSON="[{\"url\":\"https://app.example.com/callback?access_token=$JWT\"}]"
OUT="$("$WRAPPER" requests --json 2>/dev/null)"
if echo "$OUT" | grep -qF "$JWT"; then fail "requests: JWT-shaped string in URL survived"; else pass "requests: JWT-shaped string in URL redacted"; fi

# 4. Allowlist is install config, fail-closed by default:
#    (a) no AB_NET_REDACT_ALLOW_FILE set (default path doesn't exist here) ->
#        even a route that WOULD be allowlisted with config drops its body.
#    (b) same route, with an allowlist file granting it -> body is scrubbed,
#        not dropped.
reset_stubs
export STUB_REQUESTS_JSON='[{"url":"https://app.example.com/invoices/forecast","postData":"{\"password\":\"hunter2\",\"note\":\"ok\"}"}]'
OUT="$("$WRAPPER" requests --json 2>/dev/null)"
if echo "$OUT" | grep -q "DROPPED-NOT-ALLOWLISTED"; then pass "requests: no allow-file configured -> body dropped by default (fail closed)"; else fail "requests: body was not dropped with no allowlist configured ($OUT)"; fi
if echo "$OUT" | grep -q "hunter2\|\"ok\""; then fail "requests: body content survived with no allowlist configured"; fi

reset_stubs
export AB_NET_REDACT_ALLOW_FILE="$ALLOW_FILE"
export STUB_REQUESTS_JSON='[{"url":"https://app.example.com/invoices/forecast","postData":"{\"password\":\"hunter2\",\"note\":\"ok\"}"}]'
OUT="$("$WRAPPER" requests --json 2>/dev/null)"
if echo "$OUT" | grep -q "hunter2"; then fail "requests: credential-shaped body key survived on an allowlisted route"; else pass "requests: credential key redacted on an allowlisted route"; fi
if echo "$OUT" | grep -q '\\"ok\\"'; then pass "requests: non-credential body content retained on an allowlisted route"; else fail "requests: allowlisted body was dropped instead of scrubbed ($OUT)"; fi

# 4b. A route that isn't in the allow file still gets its body dropped even
#     when an allow file IS configured (allowlist is an allowlist, not a
#     switch that opens every route once any file exists).
reset_stubs
export AB_NET_REDACT_ALLOW_FILE="$ALLOW_FILE"
export STUB_REQUESTS_JSON='[{"url":"https://app.example.com/some/other/route","postData":"{\"password\":\"hunter2\"}"}]'
OUT="$("$WRAPPER" requests --json 2>/dev/null)"
if echo "$OUT" | grep -q "hunter2"; then fail "requests: non-allowlisted body content survived"; else pass "requests: non-allowlisted body dropped even with an allow file present"; fi

# 5. Credential-shaped query params in a plain URL string: opaque access_token
#    and a presigned S3 URL's signature/credential/security-token.
reset_stubs
export STUB_REQUESTS_JSON='[{"url":"https://app.example.com/reports?access_token=opaque123&other=keep-me"}]'
OUT="$("$WRAPPER" requests --json 2>/dev/null)"
if echo "$OUT" | grep -q "opaque123"; then fail "requests: opaque access_token query param survived"; else pass "requests: opaque access_token query param redacted"; fi
if echo "$OUT" | grep -q "keep-me"; then pass "requests: unrelated query param left intact"; else fail "requests: unrelated query param was dropped too"; fi

reset_stubs
S3URL='https://bucket.s3.amazonaws.com/assets/report.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAEXAMPLE%2F20260101&X-Amz-Security-Token=liveSecurityTokenValue&X-Amz-Signature=liveSignatureValue'
export STUB_REQUESTS_JSON="[{\"url\":\"$S3URL\"}]"
OUT="$("$WRAPPER" requests --json 2>/dev/null)"
if echo "$OUT" | grep -q "liveSecurityTokenValue\|liveSignatureValue\|AKIAEXAMPLE"; then fail "requests: presigned S3 URL credential material survived"; else pass "requests: presigned S3 URL signature/credential/security-token redacted"; fi

# 5b. Same two cases inside a HAR request.url string.
reset_stubs
export STUB_HAR_JSON="{\"log\":{\"entries\":[{\"request\":{\"url\":\"$S3URL\"},\"response\":{}}]}}"
OUT_PATH_S3="$WORKDIR/s3.har.json"
"$WRAPPER" har-stop "$OUT_PATH_S3" >/dev/null 2>/dev/null
if [ -s "$OUT_PATH_S3" ] && grep -q "liveSecurityTokenValue\|liveSignatureValue\|AKIAEXAMPLE" "$OUT_PATH_S3"; then
  fail "har-stop: presigned S3 URL credential material survived in request.url"
else
  pass "har-stop: presigned S3 URL redacted in request.url"
fi

# 5c. Google's bare `key` query param (a browser API key) in a URL string, in
#     both capture shapes and in HAR's structured queryString pairs; the other
#     query params survive, and an ordinary JSON `key` field is not touched.
reset_stubs
export AB_NET_REDACT_ALLOW_FILE="$ALLOW_FILE"
GKEY='AIzaFAKEexampleKey0000000000000000000'
MAPSURL="https://maps.googleapis.com/maps/api/js?key=$GKEY&v=3&libraries=places"
export STUB_REQUESTS_JSON="[{\"url\":\"$MAPSURL\"},{\"url\":\"https://app.example.com/invoices/list\",\"responseBody\":\"{\\\"items\\\":[{\\\"key\\\":\\\"row-17\\\"}]}\"}]"
OUT="$("$WRAPPER" requests --json 2>/dev/null)"
if echo "$OUT" | grep -qF "$GKEY"; then fail "requests: Google key query param survived"; else pass "requests: Google key query param redacted"; fi
if echo "$OUT" | grep -qF 'key=[REDACTED]&v=3&libraries=places'; then pass "requests: other Maps query params left intact"; else fail "requests: other Maps query params not intact ($OUT)"; fi
if echo "$OUT" | grep -qF 'row-17'; then pass "requests: ordinary JSON key field left intact"; else fail "requests: ordinary JSON key field was redacted ($OUT)"; fi

reset_stubs
export STUB_HAR_JSON="{\"log\":{\"entries\":[{\"request\":{\"url\":\"$MAPSURL\",\"queryString\":[{\"name\":\"key\",\"value\":\"$GKEY\"},{\"name\":\"v\",\"value\":\"3\"}]},\"response\":{}}]}}"
OUT_PATH_MAPS="$WORKDIR/maps.har.json"
"$WRAPPER" har-stop "$OUT_PATH_MAPS" >/dev/null 2>/dev/null
if [ -s "$OUT_PATH_MAPS" ] && ! grep -qF "$GKEY" "$OUT_PATH_MAPS"; then pass "har-stop: Google key redacted in request.url and queryString"; else fail "har-stop: Google key survived in HAR ($(cat "$OUT_PATH_MAPS" 2>/dev/null))"; fi
if jq -e '.log.entries[0].request | (.url | endswith("key=[REDACTED]&v=3&libraries=places")) and .queryString == [{"name":"key","value":"[REDACTED]"},{"name":"v","value":"3"}]' "$OUT_PATH_MAPS" >/dev/null 2>&1; then
  pass "har-stop: other Maps query params left intact"
else
  fail "har-stop: other Maps query params not intact ($(cat "$OUT_PATH_MAPS" 2>/dev/null))"
fi

# Google APIs also take the browser key as an x-goog-api-key request header.
reset_stubs
export STUB_REQUESTS_JSON="[{\"url\":\"https://tile.googleapis.com/v1/streetview/metadata\",\"headers\":{\"x-goog-api-key\":\"$GKEY\",\"Accept\":\"application/json\"}}]"
OUT="$("$WRAPPER" requests --json 2>/dev/null)"
if echo "$OUT" | grep -qF "$GKEY"; then fail "requests: x-goog-api-key header survived"; else pass "requests: x-goog-api-key header redacted"; fi
if echo "$OUT" | grep -qF '"Accept": "application/json"'; then pass "requests: other headers beside x-goog-api-key left intact"; else fail "requests: other headers beside x-goog-api-key not intact ($OUT)"; fi

reset_stubs
export STUB_HAR_JSON="{\"log\":{\"entries\":[{\"request\":{\"url\":\"https://tile.googleapis.com/v1/streetview/metadata\",\"headers\":[{\"name\":\"X-Goog-Api-Key\",\"value\":\"$GKEY\"},{\"name\":\"Accept\",\"value\":\"application/json\"}]},\"response\":{}}]}}"
OUT_PATH_GHDR="$WORKDIR/goog-header.har.json"
"$WRAPPER" har-stop "$OUT_PATH_GHDR" >/dev/null 2>/dev/null
if [ -s "$OUT_PATH_GHDR" ] && ! grep -qF "$GKEY" "$OUT_PATH_GHDR"; then pass "har-stop: X-Goog-Api-Key header redacted"; else fail "har-stop: X-Goog-Api-Key header survived ($(cat "$OUT_PATH_GHDR" 2>/dev/null))"; fi
if jq -e '.log.entries[0].request.headers == [{"name":"X-Goog-Api-Key","value":"[REDACTED]"},{"name":"Accept","value":"application/json"}]' "$OUT_PATH_GHDR" >/dev/null 2>&1; then
  pass "har-stop: other headers beside X-Goog-Api-Key left intact"
else
  fail "har-stop: header list not as expected ($(cat "$OUT_PATH_GHDR" 2>/dev/null))"
fi

# Other Google credential carriers: the $key alias, resumable upload ids, Drive resource keys.
reset_stubs
UPID='ADPycdFAKEuploadSession0000'
export STUB_REQUESTS_JSON="[{\"url\":\"https://storage.googleapis.com/upload/b?upload_id=$UPID&\$key=$GKEY&alt=json\",\"headers\":{\"X-Goog-Drive-Resource-Keys\":\"fileid/0-FAKEresourceKey\",\"Accept\":\"application/json\"},\"responseHeaders\":{\"X-GUploader-UploadID\":\"$UPID\"}}]"
OUT="$("$WRAPPER" requests --json 2>/dev/null)"
if echo "$OUT" | grep -qF "$UPID"; then fail "requests: resumable upload id survived"; else pass "requests: resumable upload id redacted in URL and response header"; fi
if echo "$OUT" | grep -qF "$GKEY"; then fail "requests: \$key API key alias survived"; else pass "requests: \$key API key alias redacted"; fi
if echo "$OUT" | grep -qF "0-FAKEresourceKey"; then fail "requests: Drive resource key survived"; else pass "requests: Drive resource key header redacted"; fi
if echo "$OUT" | grep -qF 'alt=json'; then pass "requests: ordinary query param beside Google credentials left intact"; else fail "requests: ordinary query param dropped ($OUT)"; fi

reset_stubs
RKEY='0-FAKEresourceKeyInLink'
DRIVEURL="https://drive.google.com/file/d/fileid/view?resourcekey=$RKEY&usp=sharing"
export STUB_HAR_JSON="{\"log\":{\"entries\":[{\"request\":{\"url\":\"$DRIVEURL\",\"queryString\":[{\"name\":\"resourcekey\",\"value\":\"$RKEY\"},{\"name\":\"usp\",\"value\":\"sharing\"}]},\"response\":{}}]}}"
OUT_PATH_DRIVE="$WORKDIR/drive.har.json"
"$WRAPPER" har-stop "$OUT_PATH_DRIVE" >/dev/null 2>/dev/null
if [ -s "$OUT_PATH_DRIVE" ] && ! grep -qF "$RKEY" "$OUT_PATH_DRIVE"; then pass "har-stop: Drive link resourcekey redacted in request.url and queryString"; else fail "har-stop: Drive link resourcekey survived ($(cat "$OUT_PATH_DRIVE" 2>/dev/null))"; fi
if grep -qF 'usp=sharing' "$OUT_PATH_DRIVE"; then pass "har-stop: other Drive link params left intact"; else fail "har-stop: other Drive link params dropped"; fi

reset_stubs
export STUB_HAR_JSON="{\"log\":{\"entries\":[{\"request\":{\"url\":\"https://app.example.com/geo/lookup\",\"postData\":{\"mimeType\":\"application/x-www-form-urlencoded\",\"params\":[{\"name\":\"key\",\"value\":\"$GKEY\"},{\"name\":\"region\",\"value\":\"north\"}]}},\"response\":{}}]}}"
OUT_PATH_FORM="$WORKDIR/form.har.json"
"$WRAPPER" har-stop "$OUT_PATH_FORM" >/dev/null 2>/dev/null
if jq -e '.log.entries[0].request.postData.params == [{"name":"key","value":"[REDACTED]"},{"name":"region","value":"north"}]' "$OUT_PATH_FORM" >/dev/null 2>&1; then
  pass "har-stop: Google key redacted in form postData.params, other params intact"
else
  fail "har-stop: form postData.params not redacted as expected ($(cat "$OUT_PATH_FORM" 2>/dev/null))"
fi

# 6. har-stop: HAR with Authorization header, cookie pair, and JWT in an
#    allowlisted postData.text all redacted in the output; raw temp file
#    does not survive.
reset_stubs
export AB_NET_REDACT_ALLOW_FILE="$ALLOW_FILE"
export STUB_HAR_JSON=$(cat <<EOF
{"log":{"entries":[{"request":{"url":"https://app.example.com/invoices/summary","headers":[{"name":"Authorization","value":"Bearer $JWT"}],"cookies":[{"name":"session","value":"live-secret-value"}],"postData":{"mimeType":"application/json","text":"{\"note\":\"$JWT\"}"}},"response":{"headers":[{"name":"Set-Cookie","value":"session=live-secret-value"}],"content":{"mimeType":"application/json","text":"{\"ok\":true}"}}}]}}
EOF
)
BEFORE_TMP=$(find "${TMPDIR:-/tmp}" -maxdepth 1 -name 'ab-net-raw.*' 2>/dev/null | wc -l)
OUT_PATH="$WORKDIR/capture.har.json"
if "$WRAPPER" har-stop "$OUT_PATH" >/dev/null 2>"$WORKDIR/har.err"; then
  pass "har-stop: wrapper exited 0"
else
  fail "har-stop: wrapper failed unexpectedly ($(cat "$WORKDIR/har.err"))"
fi
if [ -s "$OUT_PATH" ]; then
  CONTENT="$(cat "$OUT_PATH")"
  if echo "$CONTENT" | grep -qF "live-secret-value" || echo "$CONTENT" | grep -qF "$JWT"; then
    fail "har-stop: redacted output still contains a live credential"
  else
    pass "har-stop: Authorization/cookie/JWT redacted in HAR output"
  fi
else
  fail "har-stop: no output file written"
fi
AFTER_TMP=$(find "${TMPDIR:-/tmp}" -maxdepth 1 -name 'ab-net-raw.*' 2>/dev/null | wc -l)
if [ "$AFTER_TMP" -le "$BEFORE_TMP" ]; then pass "har-stop: raw HAR temp file cleaned up"; else fail "har-stop: raw HAR temp file left behind"; fi

# 7. Fail-closed: unparsable capture is dropped, never echoed, non-zero exit
reset_stubs
export STUB_REQUESTS_JSON='not json at all, just text with a Bearer abc123 and eyJhbGciOiJIUzI1NiJ9.eyJmYWtlIjoxfQ.notarealsig'
set +e
OUT="$("$WRAPPER" requests --json 2>/dev/null)"
RC=$?
set -e 2>/dev/null || true
if [ "$RC" -ne 0 ]; then pass "requests: unparsable capture exits non-zero"; else fail "requests: unparsable capture exited 0"; fi
if echo "$OUT" | grep -q "abc123\|notarealsig"; then fail "requests: unparsable capture echoed raw content"; else pass "requests: unparsable capture never echoed raw content"; fi

# 7b. Fail-closed for har-stop: agent-browser itself fails -> no output file
reset_stubs
export STUB_HAR_FAIL=1
OUT_PATH2="$WORKDIR/should-not-exist.json"
set +e
"$WRAPPER" har-stop "$OUT_PATH2" >/dev/null 2>/dev/null
RC=$?
set -e 2>/dev/null || true
if [ "$RC" -ne 0 ]; then pass "har-stop: agent-browser failure surfaces non-zero"; else fail "har-stop: agent-browser failure was swallowed"; fi
if [ -e "$OUT_PATH2" ]; then fail "har-stop: output path exists despite capture failure"; else pass "har-stop: no output file on capture failure"; fi

# 8. Back-compat calling form: pre-v5 callers pass no subcommand at all
#    (`ab-net-redact.sh --session <name> ...`), which historically always
#    meant `network requests --json`.
reset_stubs
export STUB_REQUESTS_JSON='[{"url":"https://app.example.com/invoices/forecast","headers":{"Authorization":"Bearer abc.def.ghi"}}]'
OUT="$("$WRAPPER" --session myapp 2>/dev/null)"
if echo "$OUT" | grep -q "abc.def.ghi"; then fail "back-compat: live Authorization header value survived"; else pass "back-compat: no-subcommand form redacts same as 'requests'"; fi

# 9. har-stop into a missing output directory must fail loudly, not silently
#    (shadow-review #724 F2): the wrapper runs under `-uo pipefail`, not `-e`,
#    so an unchecked `mv "$TMP_OUT" "$OUT_PATH"` printed to stderr and still
#    fell through to `exit 0` — the caller recorded the capture as saved while
#    no output file existed anywhere. Assert both the non-zero exit AND that
#    no output file is left at, or under, the missing path.
reset_stubs
export STUB_HAR_JSON='{"log":{"entries":[]}}'
OUT_PATH_MISSING_DIR="$WORKDIR/no-such-dir/capture.har.json"
set +e
"$WRAPPER" har-stop "$OUT_PATH_MISSING_DIR" >/dev/null 2>"$WORKDIR/missingdir.err"
RC=$?
set -e 2>/dev/null || true
if [ "$RC" -ne 0 ]; then pass "har-stop: missing output directory surfaces non-zero exit"; else fail "har-stop: missing output directory silently exited 0"; fi
if [ -e "$OUT_PATH_MISSING_DIR" ]; then fail "har-stop: output file exists despite missing directory"; else pass "har-stop: no output file written when output directory is missing"; fi
if grep -q "could not write" "$WORKDIR/missingdir.err"; then pass "har-stop: missing output directory reported on stderr"; else fail "har-stop: no error surfaced for missing output directory ($(cat "$WORKDIR/missingdir.err"))"; fi

# 10. F1 fixture: the REAL flat shape `agent-browser network request <id> --json`
#     emits on the pinned 0.33.0 (upstream `cli/src/native/actions.rs` —
#     `TrackedRequest` at :160-178 carries top-level `status`/`responseHeaders`,
#     and `handle_request_detail` at :10158-10201 adds a top-level
#     `responseBody` on top of that same flat object). This is NOT the nested
#     `{"response": {...}}` shape the old fixture above used — that shape is
#     never emitted by this tool. `BODY_KEYS` deliberately still contains
#     "response"/"content" (over-redaction is the safe failure if some future
#     version nests bodies), so this fixture only has to prove today's real
#     shape survives correctly: status and non-sensitive headers kept,
#     Authorization/set-cookie redacted, and the body dropped (no allowlist
#     configured).
reset_stubs
export STUB_REQUESTS_JSON='{"url":"https://app.example.com/api/report","method":"GET","headers":{"Authorization":"Bearer abc.def.ghi","Accept":"application/json"},"timestamp":1700000000000,"resourceType":"Fetch","requestId":"1234.5","status":200,"responseHeaders":{"content-type":"application/json","Set-Cookie":"session=live-secret-value"},"mimeType":"application/json","responseBody":"{\"secret\":\"do-not-leak\"}"}'
OUT="$("$WRAPPER" request 1234.5 --json 2>/dev/null)"
if echo "$OUT" | grep -q '"status": 200'; then pass "flat 0.33.0 shape: top-level status survives"; else fail "flat 0.33.0 shape: top-level status did not survive ($OUT)"; fi
if echo "$OUT" | grep -q '"content-type": "application/json"'; then pass "flat 0.33.0 shape: non-sensitive response header survives"; else fail "flat 0.33.0 shape: non-sensitive response header dropped ($OUT)"; fi
if echo "$OUT" | grep -q "abc.def.ghi"; then fail "flat 0.33.0 shape: live Authorization header value survived"; else pass "flat 0.33.0 shape: Authorization header redacted"; fi
if echo "$OUT" | grep -q "live-secret-value"; then fail "flat 0.33.0 shape: live Set-Cookie value survived"; else pass "flat 0.33.0 shape: Set-Cookie header redacted"; fi
if echo "$OUT" | grep -q "do-not-leak"; then fail "flat 0.33.0 shape: responseBody content survived"; else pass "flat 0.33.0 shape: responseBody dropped (no allowlist configured)"; fi

if [ "$FAIL" -ne 0 ]; then
  echo "--- FAILED ---"
  exit 1
fi
echo "--- all ab-net-redact tests passed ---"
