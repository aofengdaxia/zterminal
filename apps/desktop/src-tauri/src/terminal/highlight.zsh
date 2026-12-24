# Private, per-session .zshenv. Restore the real startup directory before
# loading user files. Don't export the OSC marker to child processes.
if (( $+ZTERMINAL_ORIGINAL_ZDOTDIR )); then
  export ZDOTDIR="$ZTERMINAL_ORIGINAL_ZDOTDIR"
  unset ZTERMINAL_ORIGINAL_ZDOTDIR
else
  unset ZDOTDIR
fi
typeset -g _zt_tag="${ZTERMINAL_STATUS_TAG-}"
unset ZTERMINAL_STATUS_TAG

function _zt_start {
  builtin printf '\033]633;%s;C\007' "$_zt_tag"
}

function _zt_status {
  local code=$? role=user place=other
  (( EUID == 0 )) && role=root
  case "$PWD" in
    /) place=root ;;
    "$HOME") place=home ;;
    "$HOME"/*) place=workspace ;;
    /var/log|/var/log/*) place=logs ;;
    /tmp|/tmp/*) place=temp ;;
    /etc|/etc/*) place=config ;;
  esac
  # The native reader replaces this private marker with a session-local index.
  local dir="$PWD" LC_ALL=C
  [[ $dir == /* && $dir != *[[:cntrl:]]* && $#dir -le 4096 ]] || dir=''
  builtin printf '\033]634;%s;%s\007' "$_zt_tag" "$dir"
  builtin printf '\033]633;%s;D;%s;%s;%s\007' "$_zt_tag" "$code" "$role" "$place"
  return 0
}

# ZLE owns the editable buffer. (z) only tokenizes. No evaluation, subprocess
# or filesystem probing while typing. Indices are characters, not UTF-8 bytes.
function _zterminal_highlight {
  emulate -L zsh
  setopt extendedglob
  region_highlight=( "${(@)region_highlight:#* memo=zterminal}" )
  [[ $CONTEXT == (start|cont) && -n $BUFFER ]] || return 0
  (( $#BUFFER <= 8192 && ! PENDING )) || return 0
  local token color group value part inword prefix
  integer pos=0 end=0 first=1 count=0 target=0 split sub=0 opts=1
  for token in "${(@z)BUFFER}"; do
    (( ++count <= 192 )) || break
    while [[ $BUFFER[pos+1] == [[:space:]] ]]; do (( ++pos )); done
    (( end = pos + $#token ))
    [[ $BUFFER[pos+1,end] == "$token" ]] || break
    color='' value=$token
    case "$token" in
      '|'|'|&'|'&&'|'||'|';'|'&'|'('|')')
        color='211,bold'; first=1; group=''; target=0; opts=1 ;;
      '<'|'>'|'>>'|'<<'|<->'>'|<->'>>') color='211,bold'; target=1 ;;
      if|then|elif|else|fi|for|in|while|until|do|done|case|esac|function|'[['|']]'|'{'|'}')
        color='213,bold'; first=1; group='' ;;
      '#'*) color=245 ;;
      *)
        if [[ $token == -- && opts -eq 1 ]]; then
          color=222; opts=0
        elif [[ $token == -* && opts -eq 1 && target -eq 0 ]]; then
          color=222
          if [[ $token == -*'='* ]]; then
            prefix=${token%%=*}
            (( split = pos + $#prefix ))
            region_highlight+=( "$pos $split fg=222 memo=zterminal" "$split $((split+1)) fg=211 memo=zterminal" )
            pos=$((split+1)); value=${token#*=}; color=''
          elif [[ "$group:$token" == (sudo:-[ug]|sudo:--user|env:-u|docker:-[Hcfp]|docker:--context|docker:--file|docker:--project-name|git:-[Cc]|kubectl:-n|kubectl:--namespace) ]]; then
            target=1
          fi
        elif [[ $token == [a-zA-Z_][a-zA-Z0-9_]#'='* ]]; then
          prefix=${token%%=*}
          (( split = pos + $#prefix ))
          region_highlight+=( "$pos $split fg=183 memo=zterminal" "$split $((split+1)) fg=211 memo=zterminal" )
          pos=$((split+1)); value=${token#*=}
        elif (( target )); then
          target=0
        elif (( first )); then
          group=${token:t}
          case $group in
            sudo|su|doas) color='209,bold' ;;
            command|exec|env|time|nohup) color='81,bold' ;;
            *)
              color='81,bold'; first=0
              if [[ $token == [[:alnum:]_.-]## ]] && ! (( $+commands[$token] || $+builtins[$token] || $+functions[$token] || $+aliases[$token] )); then
                color='203,underline'
              fi ;;
          esac
        elif [[ $group == (git|docker|brew|npm|cargo|kubectl|systemctl|podman|pip|yarn|pnpm|apt|apt-get|dnf|yum|ip|docker-compose|helm|conda|service|ufw|pm2|go|rustup|redis-cli|journalctl|launchctl|podman-compose|nginx|ssh-keygen|aws|gcloud) ]]; then
          color='80,bold'
          [[ $token == (compose|container|image|network|volume|system|builder|remote|stash|config|service|context|stack|buildx|cluster|rollout|worktree) ]] || group=''
        fi
        if [[ -z $color ]]; then
          case $value in
            '"'*|"'"*) color=149 ;;
            '$'*) color=183 ;;
            <->|<->.<->|<->(ms|s|m|h|d|M|G|MB|GB|MiB|GiB)) color=216 ;;
            <->:<->|<->.<->.<->.<->*|*'@'*|*'://'*|*:<->) color=117 ;;
            *'*'*|*'?'*) color=213 ;;
            */*|'.'|'..'|'~'|*.*) color='147,underline' ;;
            *) [[ $group == cd ]] && color='147,underline' || color=159 ;;
          esac
        fi ;;
    esac
    if (( end > pos )) && [[ -n $color ]]; then
      region_highlight+=( "$pos $end fg=$color memo=zterminal" )
      if [[ $value == '"'* ]]; then
        # Highlight a simple parameter expansion inside a double quoted string.
        inword=$value; sub=$pos
        while (( ++count < 192 )) && [[ $inword =~ '^(.*)(\$[a-zA-Z_][a-zA-Z0-9_]*)(.*)$' ]]; do
          part=$match[2]; inword=$match[1]
          [[ $inword == *'\' ]] || region_highlight+=( "$((sub+$#inword)) $((sub+$#inword+$#part)) fg=183 memo=zterminal" )
        done
      fi
    fi
    pos=$end
  done
  return 0
}

function _zterminal_install {
  emulate -L zsh
  precmd_functions=( "${(@)precmd_functions:#_zterminal_install}" )
  if [[ $#_zt_tag -eq 32 && $_zt_tag != *[^0-9a-f]* ]]; then
    local version=0 architecture translated
    [[ -x /usr/bin/sw_vers ]] && version=$(/usr/bin/sw_vers -productVersion)
    [[ $version == *[^0-9.]* ]] && version=0
    # MACHTYPE may describe the zsh build. Sample the session once, before
    # its first prompt. An x86_64 session alone does not imply Rosetta.
    architecture=$(command /usr/bin/uname -m 2>/dev/null) || architecture=unknown
    case "$architecture" in
      arm64) ;;
      x86_64)
        if translated=$(command /usr/sbin/sysctl -n sysctl.proc_translated 2>/dev/null) && [[ $translated == 1 ]]; then
          architecture=x86_64_rosetta
        fi ;;
      *) architecture=unknown ;;
    esac
    builtin printf '\033]633;%s;E;macos;%s;%s;zsh;%s\007' "$_zt_tag" "$version" "$architecture" "$ZSH_VERSION"
    precmd_functions=( _zt_status "${precmd_functions[@]}" )
    preexec_functions=( _zt_start "${preexec_functions[@]}" )
    _zt_status
  fi
  (( $+functions[_zsh_highlight] || $+functions[-fast-highlight] )) && return 0
  autoload -Uz add-zle-hook-widget
  add-zle-hook-widget line-pre-redraw _zterminal_highlight
}

[[ -r "${ZDOTDIR-$HOME}/.zshenv" ]] && builtin source "${ZDOTDIR-$HOME}/.zshenv"
precmd_functions+=( _zterminal_install )
