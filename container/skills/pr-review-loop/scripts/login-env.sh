#!/usr/bin/env bash
# Sourced by codex-exec.sh and the codex shim. What a Codex run prints, its environment too, goes to the model's
# provider, so a run is started without the logins it has no use for.
#
# A variable goes when its name reads as a login's or its value looks like one, so a login added later is caught without
# being listed here. Kept: Codex's own sign-in, the GitHub login gh and git use, the proxy settings every request of a
# container goes through, and the path of the Google key file. Those can still be printed. Kept too: the
# words that stand in for a login until the OneCLI gateway puts the real one in.
login_env_name='(TOKEN|TOKEN_.*|SECRET.*|PASSWORD.*|PASSWD.*|PASSPHRASE.*|_PWD|_PASS|CREDENTIAL.*|API_?KEY.*|_KEY|_KEY_[0-9]+|_KEY_ID|_AUTH|_PAT|_DSN|COOKIE.*|WEBHOOK.*|CONNECTION_STRING.*|(DATABASE|DB|PG|POSTGRES|REDIS|MONGO|MYSQL)_UR[IL].*)$'
login_env_value='(://[^/?#@[:space:]]*:[^/?#@[:space:]]+@|https?://[^/?#@:[:space:]]+@|-----BEGIN [A-Z ]*PRIVATE KEY|([Bb]earer|[Bb]asic) +[A-Za-z0-9._~+/-]{8}|[Pp]assword=[^$[:space:]]{4}|(^|[^A-Za-z0-9_])(sk-|gh[opsur]_|github_pat_|glpat-|xox[abeoprs]-|xapp-|AKIA|AIza|eyJ)[A-Za-z0-9_-]{8})'
login_env_keep='^(CODEX_.*|OPENAI_API_KEY|GH_TOKEN|GITHUB_TOKEN|NANOCLAW_GH_TOKEN|GITHUB_TOKEN_FILE|GITHUB_TOKEN_IN_ENV|SSH_AUTH_SOCK|(PREVIEW_)?(HTTPS?|ALL|FTP|NO)_PROXY|GOOGLE_APPLICATION_CREDENTIALS|NANOCLAW_WORK_UNIT_KEY)$'

# JSON that carries a request header or field of that kind, as an MCP server map can.
login_env_json='["'"'"'](authorization|[a-z0-9_-]*(api[-_]?key|token|secret|password))["'"'"'][[:space:]]*:'

# login_env_scan [name...]: fills login_env_drop with the env(1) arguments that take the logins out, except the names
# given. Names only: a value never reaches a command line. Fails when the environment cannot be read in full. Git reads
# GIT_CONFIG_COUNT and its numbered keys and values as one list and stops when one is missing, so they stay or go together,
# and naming one keeps them all.
login_env_scan() {
  local entry name whole=0 end='LOGIN_ENV_END' allowed=" $* " LC_ALL=C reader git_list git_login=0 git_keep=0
  git_list=()
  # Chosen before anything is read: a second reader started after one broke off would hide the break.
  if env -0 >/dev/null 2>&1; then reader=(env -0); else reader=(perl -e 'print map { "$_=$ENV{$_}\0" } keys %ENV'); fi
  login_env_drop=()
  while IFS= read -r -d '' entry; do
    shopt -u nocasematch
    if [ "$entry" = "$end" ]; then whole=1; break; fi
    name=${entry%%=*}
    if [[ $name =~ ^GIT_CONFIG_(COUNT|(KEY|VALUE)_[0-9]+)$ ]]; then
      git_list+=(-u "$name")
      if [[ ${entry#*=} =~ $login_env_value ]]; then git_login=1; fi
      case $allowed in *" $name "*) git_keep=1 ;; esac
      continue
    fi
    case $allowed in *" $name "*) continue ;; esac
    case ${entry#*=} in placeholder | onecli-managed) continue ;; esac
    shopt -s nocasematch
    if [[ $name =~ $login_env_keep ]]; then continue; fi
    if [[ $name =~ $login_env_name ]] || [[ ${entry#*=} =~ $login_env_json ]]; then login_env_drop+=(-u "$name"); continue; fi
    shopt -u nocasematch
    if [[ ${entry#*=} =~ $login_env_value ]]; then login_env_drop+=(-u "$name"); fi
  done < <("${reader[@]}" 2>/dev/null && printf '%s\0' "$end")
  shopt -u nocasematch
  [ "$git_login" -eq 0 ] || [ "$git_keep" -eq 1 ] || login_env_drop+=("${git_list[@]}")
  [ "$whole" -eq 1 ]
}
