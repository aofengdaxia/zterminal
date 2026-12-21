# Sourced via a pipe by opt-in SSH sessions. No commands, prompts or history.
# Directory markers are consumed by the native editor bridge, not diagnostics.
if [[ -r ~/.bashrc ]]; then source ~/.bashrc; fi
__zt_environment() {
    local id=linux version=0 architecture key value
    if [[ -r /etc/os-release ]]; then
        while IFS='=' read -r key value; do
            value=${value//\"/}
            case "$key" in
                ID) [[ $value =~ ^[a-z]{1,24}$ ]] && id=$value ;;
                VERSION_ID) [[ $value =~ ^[0-9.]{1,16}$ ]] && version=$value ;;
            esac
        done </etc/os-release
    fi
    architecture=$(command uname -m 2>/dev/null)
    [[ $architecture =~ ^[a-zA-Z0-9_]{1,16}$ ]] || architecture=unknown
    builtin printf '\033]633;@TAG@;E;%s;%s;%s;bash;%s.%s\007' "$id" "$version" "$architecture" "${BASH_VERSINFO[0]}" "${BASH_VERSINFO[1]}"
}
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
__zt_environment
unset -f __zt_environment
if (( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1) )); then
    PROMPT_COMMAND=(__zt_status "${PROMPT_COMMAND[@]}")
else
    PROMPT_COMMAND="__zt_status${PROMPT_COMMAND:+;}${PROMPT_COMMAND-}"
fi
if (( BASH_VERSINFO[0] >= 5 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) )); then
    PS0='\e]633;@TAG@;C\a'"${PS0-}"
    bind 'set enable-bracketed-paste on' 2>/dev/null || :
fi
