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
__zt_environment
unset -f __zt_environment
