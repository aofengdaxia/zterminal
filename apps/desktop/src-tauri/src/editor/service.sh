# Read by a separate /bin/sh, never a terminal. The executable and action
# are constants. A reload also requires the reviewed master and config hash.
set -eu
PATH=/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/sbin:/usr/local/bin:/opt/homebrew/sbin:/opt/homebrew/bin
export PATH LC_ALL=C
unset PHPRC PHP_INI_SCAN_DIR
kind=$1
action=$2
fingerprint() {
    if command -v sha256sum >/dev/null; then sha256sum
    else shasum -a 256
    fi
}
processes() {
    ps -axww -o pid=,ppid=,args= | awk -v service="$kind" '
      service=="nginx" && $3=="nginx:" && $4=="master" && $5=="process" {
          masters++; master=$1
          if (NF>6 && $0 !~ / -g daemon (on|off); master_process on; *$/) custom=1
          if ($0 ~ / -[cp]|pid[[:space:]]/) custom=1
      }
      service=="nginx" && $3=="nginx:" && $4=="worker" && $5=="process" && NF==5 {child[$1]=$2}
      service=="fpm" && $3=="php-fpm:" && $4=="master" && $5=="process" {masters++; master=$1}
      service=="fpm" && $3=="php-fpm:" && $4=="pool" {child[$1]=$2}
      END {
          if (masters!=1 || custom) {print "master 0";exit}
          print "master " master
          for (i in child) if(child[i]==master) print "worker " i
      }'
}
if [ "$kind" = nginx ]; then
    bin=nginx
    command -v nginx >/dev/null || exit 40
    nginx -t >/dev/null 2>&1 || exit 41
    dump=$(nginx -T 2>/dev/null) || exit 41
    digest=$(printf '%s' "$dump" | fingerprint) || exit 42
    paths=$(printf '%s\n' "$dump" | awk '/^# configuration file \/.*:$/ {print substr($0,22,length($0)-22)}')
else
    [ "$kind" = fpm ] || exit 42
    count=0
    bin=
    for name in php-fpm php-fpm8.5 php-fpm8.4 php-fpm8.3 php-fpm8.2 php-fpm8.1 php-fpm8.0 php-fpm7.4; do
        command -v "$name" >/dev/null || continue
        if [ -z "$bin" ]; then bin=$name; fi
        case "$name" in
            php-fpm) unit=php-fpm.service ;;
            *) unit=php${name#php-fpm}-fpm.service ;;
        esac
        if systemctl is-active --quiet "$unit" 2>/dev/null; then
            count=$((count+1)); bin=$name; active=$unit
        fi
    done
    [ -n "$bin" ] || exit 40
    # PHP may exit successfully even if its ini parser issued a warning.
    testlog=$("$bin" -t 2>&1) || exit 41
    case "$testlog" in *"syntax error"*|*"PHP:  syntax"*|*"PHP Warning"*) exit 41;; esac
    info=$("$bin" -i 2>/dev/null) || exit 41
    paths=$(printf '%s\n' "$info" | awk '
      /^Loaded Configuration File => \// {sub(/^Loaded Configuration File => /,"");print}
      /^Additional .ini files parsed => / {sub(/^Additional .ini files parsed => /,""); more=1}
      more && /^\// {sub(/,$/,"");print;next}
      more {more=0}')
    [ -n "$paths" ] || exit 42
    hashes=$(printf '%s\n' "$paths" | while IFS= read -r path; do
        [ -f "$path" ] && [ -r "$path" ] || exit 42
        fingerprint <"$path" || exit 42
    done) || exit 42
    # Include the effective FPM pool settings. Never emit their values.
    pools=$("$bin" -tt 2>&1) || exit 41
    normalized=$(printf '%s\n' "$pools" | sed 's/^\[[^]]*\] //')
    digest=$(printf '%s\n%s\n%s\n' "$paths" "$hashes" "$normalized" | fingerprint) || exit 42
fi
digest=${digest%% *}
running=$(processes)
master=$(printf '%s\n' "$running" | awk '/^master /{print $2}')
if [ "$master" -gt 1 ]; then
    # On Linux require the same executable, not just the same process name.
    if [ -d /proc/self ] && ! [ "/proc/$master/exe" -ef "$(command -v "$bin")" ]; then
        master=0
    fi
    if [ "$kind" = fpm ]; then
        if [ "$count" != 1 ] || [ "$(systemctl show -p MainPID --value "$active" 2>/dev/null)" != "$master" ]; then
            master=0
        elif ! [ -r "/proc/$master/environ" ] ||
            tr '\000' '\n' <"/proc/$master/environ" | grep -Eq '^(PHPRC|PHP_INI_SCAN_DIR)=' ||
            systemctl show -p ExecStart --value "$active" | grep -Eq ' -[cnd]| --(php-ini|no-php-ini|define)'; then
            master=0
        fi
    fi
fi
if [ "$action" = reload ]; then
    [ "$master" -gt 1 ] && [ "$master" = "$3" ] && [ "$digest" = "$4" ] || exit 44
    if [ "$kind" = nginx ]; then
        # Nginx reloads on SIGHUP. Never signal a PID taken from an editable pid file.
        kill -HUP "$master" || exit 43
    else
        systemctl --no-ask-password reload "$active" >/dev/null 2>&1 || exit 43
    fi
    exit 0
fi
printf 'hash %s\n' "$digest"
printf '%s\n' "$paths" | awk '{print "file " $0}'
if [ "$master" -gt 1 ]; then printf '%s\n' "$running"
else printf 'master 0\n'
fi
