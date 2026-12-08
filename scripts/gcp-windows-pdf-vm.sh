#!/usr/bin/env bash
# Idempotent provisioning & operations script for the Tier 2 GCP Seoul
# Windows Server 2022 PDF fallback VM (Tailscale-only, zero public IP).
#
# Spec: specs/edu-ops/monthly-exam-and-pdf.md (R6-R10)
# Usage:
#   scripts/gcp-windows-pdf-vm.sh [--dry-run] <status|create|start|stop|setup-guide> [options]
#
# Options:
#   --dry-run                Print planned commands without mutating GCP resources
#   --project <id>           GCP project ID (default: project-7a7ef156-6ea9-43dd-a46)
#   --zone <zone>            GCP zone (default: asia-northeast3-a)
#   --instance <name>        VM instance name (default: edu-ops-pdf-win)
#   --machine-type <type>    Machine type (default: e2-medium)
#   --idle-minutes <n>       Idle auto-stop minutes (default: 15)
#   --boot-disk-size <size>  Boot disk size (default: 50GB)
set -euo pipefail

PROJECT="${EDU_OPS_PDF_GCP_PROJECT:-project-7a7ef156-6ea9-43dd-a46}"
ZONE="${EDU_OPS_PDF_GCP_ZONE:-asia-northeast3-a}"
INSTANCE="${EDU_OPS_PDF_GCP_INSTANCE:-edu-ops-pdf-win}"
MACHINE_TYPE="${EDU_OPS_PDF_GCP_MACHINE_TYPE:-e2-medium}"
IMAGE_FAMILY="${EDU_OPS_PDF_GCP_IMAGE_FAMILY:-windows-2022}"
IMAGE_PROJECT="${EDU_OPS_PDF_GCP_IMAGE_PROJECT:-windows-cloud}"
BOOT_DISK_SIZE="${EDU_OPS_PDF_GCP_BOOT_DISK_SIZE:-50GB}"
BOOT_DISK_TYPE="${EDU_OPS_PDF_GCP_BOOT_DISK_TYPE:-pd-balanced}"
IDLE_MINUTES="${EDU_OPS_PDF_GCP_IDLE_MINUTES:-15}"
SUBNET="${EDU_OPS_PDF_GCP_SUBNET:-}"
DRY_RUN=false
COMMAND=""

usage() {
  cat <<'EOF'
Usage: scripts/gcp-windows-pdf-vm.sh [--dry-run] <status|create|start|stop|setup-guide> [options]

Commands:
  status       Inspect VM instance state and verify zero public IP
  create       Idempotently provision private Windows Server 2022 VM (--no-address, Tailscale-only)
  start        Idempotently start the VM if stopped/terminated
  stop         Idempotently stop the VM if running
  setup-guide  Print one-time Windows setup, 15m idle auto-stop task, vendor .exe & Korean font checklist

Options:
  --dry-run                Show commands without calling mutating GCP APIs
  --project <id>           Default: project-7a7ef156-6ea9-43dd-a46
  --zone <zone>            Default: asia-northeast3-a
  --instance <name>        Default: edu-ops-pdf-win
  --machine-type <type>    Default: e2-medium
  --idle-minutes <n>       Default: 15
  --boot-disk-size <size>  Default: 50GB
  --subnet <name>          Optional VPC subnet name
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    status | create | start | stop | setup-guide)
      if [ -n "$COMMAND" ]; then
        echo "error: multiple commands given" >&2
        exit 2
      fi
      COMMAND="$1"
      shift
      ;;
    --dry-run)
      DRY_RUN=true
      shift
      ;;
    --project)
      PROJECT="${2:-}"
      shift 2
      ;;
    --zone)
      ZONE="${2:-}"
      shift 2
      ;;
    --instance)
      INSTANCE="${2:-}"
      shift 2
      ;;
    --machine-type)
      MACHINE_TYPE="${2:-}"
      shift 2
      ;;
    --idle-minutes)
      IDLE_MINUTES="${2:-}"
      shift 2
      ;;
    --boot-disk-size)
      BOOT_DISK_SIZE="${2:-}"
      shift 2
      ;;
    --subnet)
      SUBNET="${2:-}"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ -z "$COMMAND" ]; then
  usage >&2
  exit 2
fi

if ! [[ "$PROJECT" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] \
  || ! [[ "$ZONE" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] \
  || ! [[ "$INSTANCE" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]]; then
  echo "error: invalid project, zone, or instance identifier" >&2
  exit 2
fi

if ! [[ "$IDLE_MINUTES" =~ ^[1-9][0-9]*$ ]]; then
  echo "error: --idle-minutes must be a positive integer" >&2
  exit 2
fi

run_gcloud() {
  # Keep HOME=/root default so account-scoped HOME overrides still resolve host gcloud config.
  # Always pass --quiet and redirect stdin from /dev/null so gcloud never hangs on y/N prompts.
  # Never print or log credentials/tokens.
  local gcloud_home="${GCP_ADC_HOME:-/root}"
  HOME="$gcloud_home" gcloud --quiet "$@" </dev/null
}

require_gcloud() {
  if ! command -v gcloud >/dev/null 2>&1; then
    echo "error: gcloud CLI not found on PATH" >&2
    exit 127
  fi
}

instance_status_raw() {
  run_gcloud compute instances describe "$INSTANCE" \
    --project="$PROJECT" \
    --zone="$ZONE" \
    --format='value(status)' 2>/dev/null || true
}

cmd_status() {
  if [ "$DRY_RUN" = true ]; then
    printf '[dry-run] gcloud compute instances describe %s --project=%s --zone=%s --format=%s\n' \
      "$INSTANCE" "$PROJECT" "$ZONE" \
      'json(name,status,machineType,zone,networkInterfaces[].accessConfigs[].natIP)'
    return 0
  fi
  require_gcloud
  local state nat_ip
  state=$(instance_status_raw)
  if [ -z "$state" ]; then
    printf '{"status":"not_found","project":"%s","zone":"%s","instance":"%s"}\n' \
      "$PROJECT" "$ZONE" "$INSTANCE"
    return 0
  fi
  nat_ip=$(run_gcloud compute instances describe "$INSTANCE" \
    --project="$PROJECT" \
    --zone="$ZONE" \
    --format='value(networkInterfaces[0].accessConfigs[0].natIP)' 2>/dev/null || true)
  local has_public="false"
  if [ -n "$nat_ip" ]; then
    has_public="true"
  fi
  printf '{"status":"ok","project":"%s","zone":"%s","instance":"%s","vmStatus":"%s","hasPublicIp":%s,"idleShutdownMinutes":%s}\n' \
    "$PROJECT" "$ZONE" "$INSTANCE" "$state" "$has_public" "$IDLE_MINUTES"
}

cmd_create() {
  local create_args=(
    compute instances create "$INSTANCE"
    "--project=$PROJECT"
    "--zone=$ZONE"
    "--machine-type=$MACHINE_TYPE"
    "--image-family=$IMAGE_FAMILY"
    "--image-project=$IMAGE_PROJECT"
    "--boot-disk-size=$BOOT_DISK_SIZE"
    "--boot-disk-type=$BOOT_DISK_TYPE"
    "--no-address"
    "--shielded-secure-boot"
    "--shielded-vtpm"
    "--shielded-integrity-monitoring"
    "--labels=purpose=edu-ops-pdf-fallback,network=tailscale-only,idle-stop-min=${IDLE_MINUTES}"
    "--metadata=idle-shutdown-minutes=${IDLE_MINUTES},enable-oslogin=TRUE"
  )
  if [ -n "$SUBNET" ]; then
    create_args+=("--subnet=$SUBNET")
  fi

  if [ "$DRY_RUN" = true ]; then
    printf '[dry-run] gcloud'
    printf ' %q' "${create_args[@]}"
    printf '\n'
    return 0
  fi

  require_gcloud
  local existing
  existing=$(instance_status_raw)
  if [ -n "$existing" ]; then
    printf '{"status":"already_exists","project":"%s","zone":"%s","instance":"%s","vmStatus":"%s"}\n' \
      "$PROJECT" "$ZONE" "$INSTANCE" "$existing"
    return 0
  fi

  run_gcloud "${create_args[@]}" >/dev/null
  printf '{"status":"created","project":"%s","zone":"%s","instance":"%s","machineType":"%s","hasPublicIp":false,"idleShutdownMinutes":%s}\n' \
    "$PROJECT" "$ZONE" "$INSTANCE" "$MACHINE_TYPE" "$IDLE_MINUTES"
}

cmd_start() {
  if [ "$DRY_RUN" = true ]; then
    printf '[dry-run] gcloud compute instances start %s --project=%s --zone=%s\n' \
      "$INSTANCE" "$PROJECT" "$ZONE"
    return 0
  fi
  require_gcloud
  local state
  state=$(instance_status_raw)
  if [ -z "$state" ]; then
    echo "error: instance $INSTANCE not found in $PROJECT/$ZONE" >&2
    exit 1
  fi
  if [ "$state" = "RUNNING" ]; then
    printf '{"status":"already_running","project":"%s","zone":"%s","instance":"%s","vmStatus":"RUNNING"}\n' \
      "$PROJECT" "$ZONE" "$INSTANCE"
    return 0
  fi
  run_gcloud compute instances start "$INSTANCE" \
    --project="$PROJECT" \
    --zone="$ZONE" >/dev/null
  printf '{"status":"started","project":"%s","zone":"%s","instance":"%s","vmStatus":"RUNNING"}\n' \
    "$PROJECT" "$ZONE" "$INSTANCE"
}

cmd_stop() {
  if [ "$DRY_RUN" = true ]; then
    printf '[dry-run] gcloud compute instances stop %s --project=%s --zone=%s\n' \
      "$INSTANCE" "$PROJECT" "$ZONE"
    return 0
  fi
  require_gcloud
  local state
  state=$(instance_status_raw)
  if [ -z "$state" ]; then
    echo "error: instance $INSTANCE not found in $PROJECT/$ZONE" >&2
    exit 1
  fi
  if [ "$state" = "TERMINATED" ] || [ "$state" = "STOPPED" ]; then
    printf '{"status":"already_stopped","project":"%s","zone":"%s","instance":"%s","vmStatus":"%s"}\n' \
      "$PROJECT" "$ZONE" "$INSTANCE" "$state"
    return 0
  fi
  run_gcloud compute instances stop "$INSTANCE" \
    --project="$PROJECT" \
    --zone="$ZONE" >/dev/null
  printf '{"status":"stopped","project":"%s","zone":"%s","instance":"%s","vmStatus":"TERMINATED"}\n' \
    "$PROJECT" "$ZONE" "$INSTANCE"
}

cmd_setup_guide() {
  cat <<EOF
================================================================================
Tier 2 GCP Seoul Windows Server 2022 PDF Fallback VM — One-Time Setup Checklist
================================================================================
Project       : ${PROJECT}
Zone          : ${ZONE}
Instance      : ${INSTANCE}
Machine Type  : ${MACHINE_TYPE}
Image Family  : ${IMAGE_FAMILY} (${IMAGE_PROJECT}, windows-server-2022-dc-v*)
Public IP     : NONE (--no-address; Tailscale-only boundary)
Idle Auto-Stop: ${IDLE_MINUTES} minutes (monthly cost ~\$2-4 from GCP credits)

1. PROVISION PRIVATE VM & CLOUD NAT (OUTBOUND ONLY, ZERO PUBLIC IP)
   - Ensure Cloud Router edu-ops-pdf-router and Cloud NAT edu-ops-pdf-nat
     exist in asia-northeast3 so the private VM can reach Tailscale coordination
     servers and Windows Update without a public IP:
       gcloud compute routers create edu-ops-pdf-router --region=asia-northeast3 --network=default --project=${PROJECT}
       gcloud compute routers nats create edu-ops-pdf-nat --router=edu-ops-pdf-router --region=asia-northeast3 --auto-allocate-nat-external-ips --nat-all-subnet-ip-ranges --project=${PROJECT}
   - Run:
       scripts/gcp-windows-pdf-vm.sh create

2. INITIAL ACCESS & WINDOWS OPENSSH + TAILSCALE (ZERO PUBLIC IP)
   - Connect once via IAP tunnel (gcloud compute start-iap-tunnel ${INSTANCE} 3389
     --local-host-port=localhost:13389 --project=${PROJECT} --zone=${ZONE}).
   - Install Tailscale for Windows and join the tailnet (enable unattended mode:
     tailscale up --unattended).
   - Add a Tailscale ACL grants rule permitting only TCP/22 from the Linux host
     to the VM's Tailscale IP:
       "grants": [{ "src": ["<linux-host-ip>"], "dst": ["<ip>"], "ip": ["tcp:22"] }]
   - Enable OpenSSH Server on Windows Server 2022:
       Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0
       Start-Service sshd; Set-Service -Name sshd -StartupType Automatic
   - Configure C:\\ProgramData\\ssh\\sshd_config:
       PubkeyAuthentication yes
       PasswordAuthentication no
       Match Group administrators -> authorized_keys locked to the host PDF key.
   - On the Linux host, pin the VM's Tailscale SSH host key into the dedicated
     known_hosts file (strict host-key checking; never accept-new).

3. INSTALL 15-MINUTE IDLE AUTO-STOP SCHEDULED TASK (NEVER STOPS MID-RENDER)
   - Save C:\\ProgramData\\edu-ops-pdf\\idle-watchdog.ps1 on the VM:
       \$idleMinutes = ${IDLE_MINUTES}
       \$busyProcs = @('StudyQReport','AcadReport','StudyQPdfManager','ETestMaker','PDFMerge')
       if (Get-Process -Name \$busyProcs -ErrorAction SilentlyContinue) { exit 0 }
       \$boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime()
       \$now  = [DateTime]::UtcNow
       \$deadlineFile = 'C:\\ProgramData\\edu-ops-pdf\\idle-deadline.utc'
       if ([IO.File]::Exists(\$deadlineFile)) {
         \$dl = [DateTime]::Parse((Get-Content -LiteralPath \$deadlineFile -Raw).Trim()).ToUniversalTime()
         if (\$now -lt \$dl) { exit 0 }
       } elseif ((\$now - \$boot).TotalMinutes -lt \$idleMinutes) {
         exit 0
       }
       Stop-Computer -Force
   - Register a SYSTEM Scheduled Task running every 1 minute:
       \$action  = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -NonInteractive -File C:\\ProgramData\\edu-ops-pdf\\idle-watchdog.ps1'
       \$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)
       Register-ScheduledTask -TaskName 'EduOpsPdfIdleAutoStop' -Action \$action -Trigger \$trigger -User 'SYSTEM' -RunLevel Highest -Force

4. COPY & PIN UNMODIFIED VENDOR .EXE BINARIES (100% PIXEL-IDENTICAL GUARANTEE)
   Copy the exact pinned StudyQ suite from local Windows PC (kcpalantir) into
   C:\\Program Files (x86)\\otwoline\\studyq\\ and verify SHA-256 parity:
     [ ] C:\\Program Files (x86)\\otwoline\\studyq\\report\\StudyQReport.exe (+ companion DLLs)
     [ ] C:\\Program Files (x86)\\otwoline\\studyq\\studylink\\StudyQPdfManager.exe (+ companion DLLs)
     [ ] C:\\Program Files (x86)\\otwoline\\studyq\\ipm\\ETestMaker.exe (+ companion DLLs)
   Verify with:
     Get-FileHash 'C:\\Program Files (x86)\\otwoline\\studyq\\report\\StudyQReport.exe',
                  'C:\\Program Files (x86)\\otwoline\\studyq\\studylink\\StudyQPdfManager.exe',
                  'C:\\Program Files (x86)\\otwoline\\studyq\\ipm\\ETestMaker.exe' -Algorithm SHA256

5. INSTALL WINDOWS KOREAN FONTS (EXACT GLYPH & LINE-WRAP METRICS)
   Install the Korean font pack + NanumGothic into C:\\Windows\\Fonts\\ so Haru
   PDF text layout matches kcpalantir byte-for-byte:
     [ ] malgun.ttf / malgunbd.ttf (Malgun Gothic — Windows Korean Supplemental Fonts)
     [ ] gulim.ttc (Gulim / Dotum / Batang — Korean Supplemental Fonts capability)
     [ ] NanumGothic.ttf / NanumGothicBold.ttf (NanumGothic)
   PowerShell check:
     Add-WindowsCapability -Online -Name Language.Fonts.Kore~~~und-KORE~0.0.1.0
     Get-ChildItem C:\\Windows\\Fonts | Where-Object { \$_.Name -match 'malgun|gulim|nanum' }

6. VERIFY END-TO-END PARITY
   - Check VM + Tailscale status:
       scripts/gcp-windows-pdf-vm.sh status
       edu-ops-pdf status --check-gcp
   - Render one test report with --target pc and --target gcp and confirm both
     return Producer "Haru Free PDF Library" with identical page count and layout.
   - Confirm VM stops automatically after ${IDLE_MINUTES} minutes of inactivity.
================================================================================
EOF
}

case "$COMMAND" in
  status) cmd_status ;;
  create) cmd_create ;;
  start) cmd_start ;;
  stop) cmd_stop ;;
  setup-guide) cmd_setup_guide ;;
esac
