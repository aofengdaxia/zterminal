FROM zterminal-openssh-test:local
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    i3lock xvfb xauth ca-certificates bubblewrap
COPY --chmod=0755 lock.py /usr/local/bin/lock.py
COPY clients.py /usr/local/bin/clients.py
