#!/usr/bin/env bash
# benchmarks/netem-faults.sh
# Hybrid WAN/LAN Linux tc-netem fault injection controller for the 4-node testbed:
#   - 1 Cloud Server (Manager): syncdesk-cloud-manager (WAN 172.28.10.10)
#   - 3 Staff Replicas:         syncdesk-staff-replica-{1,2,3}
#                               (WAN 172.28.10.{11,12,13}, LAN 172.28.20.{11,12,13})
#
# Schedules:
#   Schedule A: Short WAN disconnections (intact LAN 2ms+-0.5ms; WAN 85ms+-25ms, 2% loss + transient WAN blackout)
#   Schedule B: Intermittent outages & impairment (WAN 180ms+-60ms, 12% loss, 2% dup, 5% reorder + asymmetric cuts)
#   Schedule C: Long WAN/terminal isolation exceeding epoch lease threshold -> triggers epoch_evict & fencing

set -euo pipefail

CLOUD_CONTAINER="${CLOUD_CONTAINER:-syncdesk-cloud-manager}"
STAFF_1="${STAFF_1:-syncdesk-staff-replica-1}"
STAFF_2="${STAFF_2:-syncdesk-staff-replica-2}"
STAFF_3="${STAFF_3:-syncdesk-staff-replica-3}"
ALL_CONTAINERS=("$CLOUD_CONTAINER" "$STAFF_1" "$STAFF_2" "$STAFF_3")
STAFF_CONTAINERS=("$STAFF_1" "$STAFF_2" "$STAFF_3")

WAN_NETWORK="syncdesk_wan"
LAN_NETWORK="syncdesk_lan"
WAN_PREFIX="172.28.10."
LAN_PREFIX="172.28.20."

ALLOW_FALLBACK="${ALLOW_FALLBACK:-0}"
if [[ "${3:-}" == "--allow-fallback" || "${2:-}" == "--allow-fallback" ]]; then
  ALLOW_FALLBACK=1
fi

resolve_iface() {
  local container="$1"
  local prefix="$2"
  docker exec "$container" sh -c \
    "ip -o -4 addr show | awk '\$4 ~ /^${prefix//./\\.}/ {print \$2}' | head -n 1 | cut -d'@' -f1" 2>/dev/null || true
}

probe_netem() {
  local kernel_rel
  kernel_rel="$(uname -r)"
  local target="$CLOUD_CONTAINER"
  local iface
  iface="$(resolve_iface "$target" "$WAN_PREFIX")"
  if [[ -z "$iface" ]]; then
    printf '{"kernelRelease":"%s","containerRunning":false,"netemSupported":false,"reason":"container_or_wan_iface_unavailable"}\n' "$kernel_rel"
    return 0
  fi

  if docker exec "$target" sh -c "tc qdisc replace dev '$iface' root netem delay 1ms && tc qdisc del dev '$iface' root" >/dev/null 2>&1; then
    printf '{"kernelRelease":"%s","containerRunning":true,"netemSupported":true,"wanIface":"%s"}\n' "$kernel_rel" "$iface"
  else
    printf '{"kernelRelease":"%s","containerRunning":true,"netemSupported":false,"wanIface":"%s","reason":"kernel_missing_sch_netem"}\n' "$kernel_rel" "$iface"
  fi
}

apply_netem() {
  local container="$1"
  local prefix="$2"
  shift 2
  local netem_args=("$@")
  local iface
  iface="$(resolve_iface "$container" "$prefix")"
  if [[ -z "$iface" ]]; then
    return 0
  fi

  if ! docker exec "$container" tc qdisc replace dev "$iface" root netem "${netem_args[@]}" 2>/dev/null; then
    if [[ "$ALLOW_FALLBACK" == "1" ]]; then
      echo "[netem-faults] WARN: kernel lacks sch_netem on $container ($iface); caller must apply HTTP impairment fallback." >&2
      return 0
    fi
    echo "[netem-faults] ERROR: tc netem failed on $container ($iface). Load sch_netem or set ALLOW_FALLBACK=1." >&2
    exit 2
  fi
}

clear_qdisc_on() {
  local container="$1"
  local prefix="$2"
  local iface
  iface="$(resolve_iface "$container" "$prefix")"
  if [[ -n "$iface" ]]; then
    docker exec "$container" tc qdisc del dev "$iface" root >/dev/null 2>&1 || true
  fi
}

reconnect_all_bridges() {
  docker network connect --ip 172.28.10.10 "$WAN_NETWORK" "$CLOUD_CONTAINER" >/dev/null 2>&1 || true
  docker network connect --ip 172.28.10.11 "$WAN_NETWORK" "$STAFF_1" >/dev/null 2>&1 || true
  docker network connect --ip 172.28.10.12 "$WAN_NETWORK" "$STAFF_2" >/dev/null 2>&1 || true
  docker network connect --ip 172.28.10.13 "$WAN_NETWORK" "$STAFF_3" >/dev/null 2>&1 || true

  docker network connect --ip 172.28.20.11 "$LAN_NETWORK" "$STAFF_1" >/dev/null 2>&1 || true
  docker network connect --ip 172.28.20.12 "$LAN_NETWORK" "$STAFF_2" >/dev/null 2>&1 || true
  docker network connect --ip 172.28.20.13 "$LAN_NETWORK" "$STAFF_3" >/dev/null 2>&1 || true
}

clear_all() {
  reconnect_all_bridges
  for c in "${ALL_CONTAINERS[@]}"; do
    clear_qdisc_on "$c" "$WAN_PREFIX"
    clear_qdisc_on "$c" "$LAN_PREFIX"
  done
}

configure_baseline_lan() {
  for s in "${STAFF_CONTAINERS[@]}"; do
    apply_netem "$s" "$LAN_PREFIX" delay 2ms 1ms
  done
}

cmd="${1:-probe}"
phase="${2:-heal}"

case "$cmd" in
  probe)
    probe_netem
    ;;

  clear)
    clear_all
    ;;

  schedule-a)
    # Schedule A: Short WAN Disconnections (Store LAN stays healthy throughout)
    case "$phase" in
      baseline)
        clear_all
        configure_baseline_lan
        for c in "${ALL_CONTAINERS[@]}"; do
          apply_netem "$c" "$WAN_PREFIX" delay 45ms 10ms loss 1%
        done
        ;;
      short-blackout)
        # Disconnect Cloud Manager WAN uplink while Staff Replicas continue gossiping over LAN
        configure_baseline_lan
        docker network disconnect "$WAN_NETWORK" "$CLOUD_CONTAINER" >/dev/null 2>&1 || true
        ;;
      heal)
        clear_all
        configure_baseline_lan
        for c in "${ALL_CONTAINERS[@]}"; do
          apply_netem "$c" "$WAN_PREFIX" delay 45ms 10ms
        done
        ;;
      *)
        echo "Unknown schedule-a phase: $phase (expected baseline|short-blackout|heal)" >&2
        exit 1
        ;;
    esac
    ;;

  schedule-b)
    # Schedule B: Intermittent Outages, High Jitter, Packet Loss, Duplication, and Reordering
    case "$phase" in
      degraded-wan)
        clear_all
        configure_baseline_lan
        for c in "${ALL_CONTAINERS[@]}"; do
          apply_netem "$c" "$WAN_PREFIX" delay 180ms 60ms loss 12% duplicate 2% reorder 5% 50%
        done
        ;;
      asymmetric-outage)
        # Isolate staff-replica-2 from WAN while WAN remains lossy for remaining nodes
        docker network disconnect "$WAN_NETWORK" "$STAFF_2" >/dev/null 2>&1 || true
        apply_netem "$STAFF_2" "$LAN_PREFIX" delay 15ms 5ms loss 4%
        ;;
      heal)
        clear_all
        ;;
      *)
        echo "Unknown schedule-b phase: $phase (expected degraded-wan|asymmetric-outage|heal)" >&2
        exit 1
        ;;
    esac
    ;;

  schedule-c)
    # Schedule C: Long WAN + LAN Isolation Exceeding Lease Threshold -> Epoch Eviction & Fencing
    case "$phase" in
      normal)
        clear_all
        configure_baseline_lan
        for c in "${ALL_CONTAINERS[@]}"; do
          apply_netem "$c" "$WAN_PREFIX" delay 50ms 10ms
        done
        ;;
      long-isolation)
        # Complete isolation of staff-replica-3 from both WAN and LAN bridges
        docker network disconnect "$WAN_NETWORK" "$STAFF_3" >/dev/null 2>&1 || true
        docker network disconnect "$LAN_NETWORK" "$STAFF_3" >/dev/null 2>&1 || true
        ;;
      reconnect-fenced)
        # Physical link returns after epoch_evict; surviving nodes must fence stale epoch-0 packets
        docker network connect --ip 172.28.10.13 "$WAN_NETWORK" "$STAFF_3" >/dev/null 2>&1 || true
        docker network connect --ip 172.28.20.13 "$LAN_NETWORK" "$STAFF_3" >/dev/null 2>&1 || true
        ;;
      heal)
        clear_all
        ;;
      *)
        echo "Unknown schedule-c phase: $phase (expected normal|long-isolation|reconnect-fenced|heal)" >&2
        exit 1
        ;;
    esac
    ;;

  *)
    echo "Usage: $0 {probe|clear|schedule-a|schedule-b|schedule-c} [phase] [--allow-fallback]" >&2
    exit 1
    ;;
esac
