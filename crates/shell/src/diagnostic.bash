# Sourced via a pipe by opt-in SSH sessions. No commands, prompts or history.
# Directory markers are consumed by the native editor bridge, not diagnostics.
if [[ -r ~/.bashrc ]]; then source ~/.bashrc; fi
__zt_status() {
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
    local dir="$PWD" LC_ALL=C
    [[ $dir == /* && $dir != *[[:cntrl:]]* && ${#dir} -le 4096 ]] || dir=''
    builtin printf '\033]634;@TAG@;%s\007' "$dir"
    builtin printf '\033]633;@TAG@;D;%s;%s;%s\007' "$code" "$role" "$place"
    return "$code"
}
@ENVIRONMENT@
if (( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1) )); then
    PROMPT_COMMAND=(__zt_status "${PROMPT_COMMAND[@]}")
else
    PROMPT_COMMAND="__zt_status${PROMPT_COMMAND:+;}${PROMPT_COMMAND-}"
fi
if (( BASH_VERSINFO[0] >= 5 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) )); then
    PS0='\e]633;@TAG@;C\a'"${PS0-}"
    bind 'set enable-bracketed-paste on' 2>/dev/null || :
fi
