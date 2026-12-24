    local dir="$PWD" LC_ALL=C
    [[ $dir == /* && $dir != *[[:cntrl:]]* && ${#dir} -le 4096 ]] || dir=''
    builtin printf '\033]634;@TAG@;%s\007' "$dir"
