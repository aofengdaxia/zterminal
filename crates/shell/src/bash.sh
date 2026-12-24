# Loaded only by an explicitly requested interactive Bash.
if [[ -r ~/.bashrc ]]; then source ~/.bashrc; fi
if (( BASH_VERSINFO[0] < 5 )); then return; fi

@ENVIRONMENT@

# D precedes a new prompt, A marks the end of the prompt, C is emitted by
# Bash after parsing a command but before running it. Only metadata goes on
# the wire. Never run 'history', read a history file, or change HISTCONTROL.
__zt_prompt() {
    local status=$? LC_ALL=C path=$PWD hex='' octet i
    # With history disabled Bash can report the same number at A and C.
    # Omit the directory entirely as the signal to skip this prompt.
    if [[ -o history && ${HISTSIZE:-0} != 0 ]] && (( ${#path} <= 512 )); then
        for ((i=0; i<${#path}; ++i)); do
            builtin printf -v octet '%02x' "'${path:i:1}"
            hex+=$octet
        done
    fi
    builtin printf '\033]633;@TAG@;D;%s;%s\007' "$status" "$hex"
    local role=user place=other
    (( EUID == 0 )) && role=root
    case "$PWD" in
        /) place=root ;;
        "$HOME") place=home ;;
        "$HOME"/*) place=workspace ;;
        /var/log|/var/log/*) place=logs ;;
        /tmp|/tmp/*) place=temp ;;
        /etc|/etc/*) place=config ;;
    esac
@DIRECTORY@
    builtin printf '\033]635;@TAG@;D;%s;%s;%s\007' "$status" "$role" "$place"
    return "$status"
}
if (( BASH_VERSINFO[0] >= 6 || BASH_VERSINFO[1] >= 1 )); then
    PROMPT_COMMAND=(__zt_prompt "${PROMPT_COMMAND[@]}")
else
    PROMPT_COMMAND="__zt_prompt${PROMPT_COMMAND:+;}${PROMPT_COMMAND-}"
fi
PS1+='\[\e]633;@TAG@;A;\!\a\]'
PS0='\e]633;@TAG@;C;\!\a\e]635;@TAG@;C\a'"${PS0-}"
