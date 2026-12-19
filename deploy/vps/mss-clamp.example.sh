#!/usr/bin/env bash
# Example only — not invoked by install-vps.sh.
# Bidirectional TCP MSS clamp on :PORT + tcp_mtu_probing for PMTU-blackhole paths.
# Application-side ORCA_TUNNEL_TLS_ECDH_CURVE=classic shrinks TLS ClientHello but does
# not replace kernel MSS clamping for later large frames; use both.
set -euo pipefail

PORT="${ORCA_TUNNEL_TCP_PORT:-443}"
MSS="${ORCA_TUNNEL_TCP_MSS:-1360}"

# Strict digit forms (no leading zeros) before arithmetic — blocks octal/overflow wraps.
if [[ ! "$PORT" =~ ^[1-9][0-9]{0,4}$ ]]; then
  echo "error: invalid PORT=${PORT} (need decimal 1–65535, no leading zeros)" >&2
  exit 1
fi
if (( PORT < 1 || PORT > 65535 )); then
  echo "error: invalid PORT=${PORT} (need decimal 1–65535)" >&2
  exit 1
fi
if [[ ! "$MSS" =~ ^[1-9][0-9]{2,3}$ ]]; then
  echo "error: invalid MSS=${MSS} (need decimal 536–1460, no leading zeros)" >&2
  exit 1
fi
if (( MSS < 536 || MSS > 1460 )); then
  echo "error: invalid MSS=${MSS} (need decimal 536–1460)" >&2
  exit 1
fi

# IPv6 TCP option overhead is typically 20 bytes larger than IPv4.
MSS_V6=$((MSS - 20))
if (( MSS_V6 < 536 )); then
  MSS_V6=536
fi

# Persistent sysctl (example path)
#   echo 'net.ipv4.tcp_mtu_probing=1' > /etc/sysctl.d/99-orca-tunnel-mtu.conf
#   sysctl --system
sysctl -w net.ipv4.tcp_mtu_probing=1

apply_iptables_rules() {
  local cmd="$1"
  local mss_val="$2"
  # Idempotent: -C succeeds when the exact rule already exists.
  # Do not wrap this function in `if` — callers must keep set -e active so -A failures exit.
  "$cmd" -t mangle -C INPUT -p tcp --dport "$PORT" --tcp-flags SYN,RST SYN \
    -j TCPMSS --set-mss "$mss_val" 2>/dev/null || \
    "$cmd" -t mangle -A INPUT -p tcp --dport "$PORT" --tcp-flags SYN,RST SYN \
      -j TCPMSS --set-mss "$mss_val"
  "$cmd" -t mangle -C OUTPUT -p tcp --sport "$PORT" --tcp-flags SYN,RST SYN \
    -j TCPMSS --set-mss "$mss_val" 2>/dev/null || \
    "$cmd" -t mangle -A OUTPUT -p tcp --sport "$PORT" --tcp-flags SYN,RST SYN \
      -j TCPMSS --set-mss "$mss_val"
}

if command -v nft >/dev/null 2>&1; then
  # Single atomic nft -f transaction (no `destroy` — unsupported on older nftables).
  # Failure aborts the whole batch and keeps prior rules.
  nft -f - <<EOF
add table inet orca_mss_clamp
flush table inet orca_mss_clamp
table inet orca_mss_clamp {
  chain input {
    type filter hook input priority mangle; policy accept;
    tcp dport ${PORT} tcp flags syn / syn,rst tcp option maxseg size set ${MSS}
  }
  chain output {
    type filter hook output priority mangle; policy accept;
    tcp sport ${PORT} tcp flags syn / syn,rst tcp option maxseg size set ${MSS}
  }
}
EOF
  echo "applied nftables MSS clamp=${MSS} on :${PORT} (table inet orca_mss_clamp, atomic)"
elif command -v iptables >/dev/null 2>&1; then
  apply_iptables_rules iptables "$MSS"
  if command -v ip6tables >/dev/null 2>&1; then
    # Not in an `if cmd;` condition — set -e applies; any write failure exits non-zero.
    apply_iptables_rules ip6tables "$MSS_V6"
    echo "applied iptables/ip6tables MSS clamp v4=${MSS} v6=${MSS_V6} on :${PORT} (mangle, idempotent)"
  else
    echo "warning: applied IPv4 iptables MSS clamp=${MSS} on :${PORT}; ip6tables not found — IPv6 not clamped" >&2
  fi
else
  echo "error: neither nft nor iptables found" >&2
  exit 1
fi
