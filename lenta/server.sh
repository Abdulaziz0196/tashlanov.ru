#!/usr/bin/env bash
# Lenta uchun shaxsiy server (Shadowsocks). VPS'da bitta buyruq:
#   curl -fsSL https://abdulaziz0196.github.io/tashlanov.ru/lenta/server.sh | sudo bash -s -- [PORT]
# PORT berilmasa 443 ishlatiladi. Oxirida ilovaga qo'yiladigan "ss://..." havola chiqadi.
set -e
BASE="${LENTA_BASE:-https://abdulaziz0196.github.io/tashlanov.ru/lenta}"
ENVF=/etc/lenta-ss.env
[ -f "$ENVF" ] && . "$ENVF" 2>/dev/null || true
PORT="${1:-${PORT:-443}}"
gen() { head -c 64 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 22; }
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ip=$(curl -4 -fsS -m 8 https://api.ipify.org 2>/dev/null || curl -4 -fsS -m 8 https://ifconfig.me 2>/dev/null || hostname -I | awk '{print $1}')
link() { printf 'ss://%s@%s:%s#Lenta' "$(printf 'aes-256-gcm:%s' "$1" | base64 -w0 | tr '+/' '-_' | tr -d '=')" "$ip" "$PORT"; }
listening() { (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; }

MODE="${LENTA_MODE:-auto}"
if [ "$MODE" = auto ]; then
  if [ "$(id -u)" = 0 ] && command -v apt-get >/dev/null 2>&1 && command -v systemctl >/dev/null 2>&1; then MODE=apt
  elif command -v node >/dev/null 2>&1; then MODE=node
  else echo "Xato: root + apt (Ubuntu/Debian) yoki Node.js kerak."; exit 1; fi
fi

if [ "$MODE" = apt ]; then
  say "1/3 Shadowsocks o'rnatilmoqda…"
  PASS="${PASS:-$(gen)}"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq >/dev/null 2>&1 || true
  apt-get install -y -qq shadowsocks-libev curl >/dev/null
  say "2/3 Sozlanmoqda…"
  cat > /etc/shadowsocks-libev/config.json <<JSON
{"server":["0.0.0.0"],"mode":"tcp_and_udp","server_port":$PORT,"password":"$PASS","timeout":300,"method":"aes-256-gcm"}
JSON
  printf 'PASS=%s\nPORT=%s\n' "$PASS" "$PORT" > "$ENVF"; chmod 600 "$ENVF"
  # tezlik: BBR (xavfsiz; qo'llanmasa — o'tkazib yuboriladi)
  { sysctl -w net.core.default_qdisc=fq net.ipv4.tcp_congestion_control=bbr >/dev/null 2>&1 && printf 'net.core.default_qdisc=fq\nnet.ipv4.tcp_congestion_control=bbr\n' > /etc/sysctl.d/99-lenta-bbr.conf; } || true
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then ufw allow "$PORT"/tcp >/dev/null; ufw allow "$PORT"/udp >/dev/null; fi
  say "3/3 Ishga tushirilmoqda…"
  systemctl enable shadowsocks-libev >/dev/null 2>&1 || true
  systemctl restart shadowsocks-libev
  sleep 2
  systemctl is-active --quiet shadowsocks-libev || { journalctl -u shadowsocks-libev -n 20 --no-pager; echo "Xato: server ishga tushmadi."; exit 1; }
else
  say "Node rejimi (root yo'q) — ss-server.js yuklanmoqda…"
  DIR="$HOME/lenta-ss"; mkdir -p "$DIR"
  curl -fsSL "$BASE/ss-server.js" -o "$DIR/ss-server.js"
  if [ -s "$DIR/pass" ]; then PASS=$(cat "$DIR/pass"); else PASS="${PASS:-$(gen)}"; echo "$PASS" > "$DIR/pass"; chmod 600 "$DIR/pass"; fi
  pkill -f "$DIR/ss-server.js" 2>/dev/null || true
  nohup node "$DIR/ss-server.js" "$PORT" "$PASS" > "$DIR/log" 2>&1 &
  sleep 2
  listening || { cat "$DIR/log"; echo "Xato: server ishga tushmadi (port band yoki ruxsat yo'q?)."; exit 1; }
  echo "Qayta ishga tushirish (server o'chib qolsa):  nohup node $DIR/ss-server.js $PORT \$(cat $DIR/pass) > $DIR/log 2>&1 &"
fi

say "TAYYOR! Quyidagi havolani Lenta ilovasiga qo'ying (ikkita server bo'lsa — har birini alohida qatorga):"
echo
link "$PASS"
echo
echo
echo "Server: $ip  ·  port: $PORT (TCP). Provayderning xavfsizlik devorida (firewall) shu port ochiq bo'lishi kerak."
