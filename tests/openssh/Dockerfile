FROM debian:trixie-slim
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    openssh-server gnome-keyring dbus-daemon libsecret-tools libglib2.0-bin \
    && useradd -m -u 12001 authsvc && useradd -m -u 12002 desktop \
    && useradd -m -u 12003 assistant && useradd -m -u 12004 sshtrial \
    && install -d -m 0755 /run/sshd \
    && install -d -m 0700 -o authsvc -g authsvc /run/authsvc \
    && install -d -m 0700 -o sshtrial -g sshtrial /home/sshtrial/inbox \
    && chmod 0700 /home/authsvc /home/desktop /home/assistant /home/sshtrial
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3 \
    && useradd -m -u 12005 inspector && chmod 0700 /home/inspector
COPY exercise.sh /usr/local/bin/exercise.sh
COPY tasks.py /usr/local/bin/tasks.py
COPY --chmod=0755 trial-guard.sh /usr/local/bin/trial-guard
