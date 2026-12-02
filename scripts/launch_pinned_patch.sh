#!/usr/bin/env bash
# Start a fixed release profile outside the production checkout.
set -euo pipefail
umask 077

KAP_SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
case "${1:-}" in
  agent-panels)
    KAP_SCRIPT="$KAP_SCRIPT_DIR/deploy_agent_panels_update.py"
    KAP_REVISION=a0e0928d10a34ef8fb7dbc3b91ef618915e990ed
    ;;
  maintenance-counts)
    KAP_SCRIPT="$KAP_SCRIPT_DIR/deploy_maintenance_counts_update.py"
    KAP_REVISION=87a4b66e3f3a4582357be087920f8fa8771ef5c7
    ;;
  product-motion)
    KAP_SCRIPT="$KAP_SCRIPT_DIR/deploy_product_motion_update.py"
    KAP_REVISION=8ecd00e1b1643263a2e44bfa81e531ad4ce560ab
    ;;
  workspace-ux)
    KAP_SCRIPT="$KAP_SCRIPT_DIR/deploy_workspace_ux_update.py"
    KAP_REVISION=90b2f607ad5929f270b64e3a32f57a5798d6b9e0
    ;;
  company-originals)
    KAP_SCRIPT="$KAP_SCRIPT_DIR/deploy_company_originals_update.py"
    KAP_REVISION=9c69dd18cb9f8591b283a8abef9afcceef8df211
    ;;
  personal-connector)
    KAP_SCRIPT="$KAP_SCRIPT_DIR/deploy_personal_connector_update.py"
    KAP_REVISION=2b42e97f547b6eb567adcea4f4043bedaae1232d
    ;;
  *) echo '请选择已固定的发布配置。' >&2; exit 2 ;;
esac
test -f "$KAP_SCRIPT"
test "$(id -un)" = ubuntu
sudo -v
git -C /data/kap/repo cat-file -e "$KAP_REVISION^{commit}"

KAP_LAUNCH="$(mktemp -d "$HOME/kap-$1-launch-XXXXXX")"
KAP_INVENTORY="$(sudo -n mktemp -d "/data/kap/release-preparations/inventory-$1-XXXXXXXXXX")"
KAP_RUN="$(sudo -n mktemp -d /data/kap/release-preparations/release-XXXXXXXXXX)"
KAP_LOG="$KAP_LAUNCH/progress.log"
: > "$KAP_LOG"
printf '%s\n' "$KAP_INVENTORY" | sudo -n tee "$KAP_RUN/inventory-path.txt" > /dev/null
sudo -n chmod 600 "$KAP_RUN/inventory-path.txt"
printf '%s\n' "$KAP_SCRIPT" > "$KAP_LAUNCH/helper-path.txt"
printf '%s\n' "$KAP_RUN" > "$KAP_LAUNCH/record-path.txt"

nohup bash -c '
  set +e
  sudo -n flock -n -E 75 /data/kap/repo/.git/kap-deploy.lock \
    env GIT_OPTIONAL_LOCKS=0 python3 -B -u "$1" \
    --inventory "$2" --output "$3"
  result=$?
  printf "\n部署任务退出码：%s\n" "$result"
  printf "%s\n" "$result" > "$4/exit-code"
  exit "$result"
' _ "$KAP_SCRIPT" "$KAP_INVENTORY" "$KAP_RUN" "$KAP_LAUNCH" \
  > "$KAP_LOG" 2>&1 < /dev/null &
KAP_PID=$!

printf '后台 PID：%s\n' "$KAP_PID"
printf '盘点记录目录：%s\n' "$KAP_INVENTORY"
printf '部署记录目录：%s\n' "$KAP_RUN"
printf '脱敏进度日志：%s\n' "$KAP_LOG"
printf '查看进度：tail --pid=%s -n +1 -f %q\n' "$KAP_PID" "$KAP_LOG"
printf '后台任务已提交，断开终端不影响执行，请勿重复启动。\n'
tail -n 40 "$KAP_LOG"
