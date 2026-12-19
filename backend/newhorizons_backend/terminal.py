from __future__ import annotations

import re
import shlex
from typing import Any


DEVICE_COMMAND_ALLOWLIST = {
    "status",
    "query",
    "check_update",
    "apply_update",
    "reboot",
    "reboot_wifi_setup",
    "enter_maintenance",
    "exit_maintenance",
    "memory_status",
    "sensor_sample",
    "battery_status",
    "scan_health",
    "storage_status",
    "task_list",
    "crash_log",
    "crash_clear",
    "health",
    "service_list",
    "service_restart",
    "dmesg",
    # v1.19.0 task manager. Stops last until reboot; nothing is persisted.
    "sysmon",
    "thread_list",
    "task_stop",
    "task_start",
    "task_set_period",
    "service_stop",
    "service_start",
    "app_stop",
    "app_start",
    "app_reorder",
    "set_time",
    "clock_sync",
    "clock_status",
    "set_clock_config",
    "set_power_profile",
    "config_schema",
    "config_get",
    "config_set",
    "capabilities",
    "commands",
    "app_list",
    "app_revive",
    "app_events",
    "app_view",
    "app_list_packages",
    "app_install",
    "app_uninstall",
    "app_activate",
    "app_deactivate",
    "app_verify",
    "app_reindex",
    "calibration_status",
    "calibration_enable",
    "calibration_disable",
    "calibration_clear_profile",
    "calibration_session_begin",
    "calibration_session_abort",
    "calibration_session_commit",
    "calibration_dump_tare",
    "calibration_dump_fit",
    "calibration_set_fit",
    "calibration_set_reference",
    "calibration_dump_level",
    "calibration_delete_level",
    "calibration_capture_tare",
    "calibration_capture_cell",
    "calibration_capture_all",
    "calibration_tare_capture",
    "calibration_tare_clear",
    "findme_discover",
    "findme_switch_gateway",
    "set_matrix_layout",
    "set_scan_timing",
    "set_stream_buffer",
    "set_charge_profile",
    "set_battery_profile",
    "resync_battery_gauge",
    # v2.0.F: the Vref DAC, the calibration switch, range and the Vref sweep.
    "set_vref",
    "calibration_switch",
    "set_range",
    "set_readout",  # v2.12: set_range's new name
    "rfb_measure",
    "vref_sweep",
    "matrix_sample",
    "i2c_scan",
    "power_set_state",
    "set_action_button",
    "set_log",
    "set_ota_config",
    "set_indicators",
    "set_imu",
    "set_mag",
    "set_mag_calibration",
    # Developer mode: NH IDE may target the device and app log() lines become
    # events. Switched only from signed-in Desktop/Studio/Pocket; persisted.
    "set_dev_mode",
    "set_filter",
    "set_raw_adc",
    "file_list",
    "file_read_begin",
    "file_read_chunk",
    "file_write_begin",
    "file_write_chunk",
    "file_write_finish",
    "file_delete",
    "log_tail",
    "log_clear",
}


# Scopes the firmware's Storage exposes. "proc" is read-only: it is a synthetic
# view (/proc/apps, /proc/tasks, ...) with no files behind it.
READABLE_SCOPES = {"user", "logs", "calibration", "proc"}
WRITABLE_SCOPES = {"user", "logs", "calibration"}
WRITE_COMMANDS = {"file_write_begin", "file_write_chunk", "file_write_finish", "file_delete"}


def validate_device_command_payload(payload: dict[str, Any], device_commands: set[str] | None = None) -> dict[str, Any]:
    """`device_commands`: the target device's own public commands (its
    `commands` catalog, firmware v1.15.0+), accepted on top of the static
    allowlist so a command added to the firmware needs no backend change."""
    command = str(payload.get("command") or "").strip()
    if not command or (command not in DEVICE_COMMAND_ALLOWLIST and command not in (device_commands or ())):
        raise ValueError("unknown_command")
    result = dict(payload)
    result["command"] = command
    if command == "set_battery_profile":
        capacity_mah = result.get("capacity_mah")
        max_charge_current_ma = result.get("max_charge_current_ma")
        if isinstance(capacity_mah, bool) or isinstance(max_charge_current_ma, bool) or not isinstance(capacity_mah, int) or not isinstance(max_charge_current_ma, int):
            raise ValueError("invalid_battery_profile")
        if capacity_mah <= 0 or not 100 <= max_charge_current_ma <= 350 or max_charge_current_ma % 10:
            raise ValueError("invalid_battery_profile")
    if "scope" in result:
        scope = str(result.get("scope") or "user").strip()
        if scope not in READABLE_SCOPES:
            raise ValueError("invalid_scope")
        # /proc is synthesised by the firmware and has no backing files, so a
        # write against it can only ever fail on the device. Reject it here,
        # where the error can still name the reason.
        if scope not in WRITABLE_SCOPES and command in WRITE_COMMANDS:
            raise ValueError("read_only_scope")
        result["scope"] = scope
    return result


def terminal_help_items() -> list[dict[str, str]]:
    return [
        {
            "command": "status",
            "description": "Query device status.",
            "example": "status",
        },
        {
            "command": "check-update",
            "description": "Check the Arduino firmware update manifest.",
            "example": "check-update",
        },
        {
            "command": "apply-update",
            "description": "Apply an Arduino whole-firmware OTA update.",
            "example": "apply-update",
        },
        {
            "command": "enter-maintenance",
            "description": "Enter maintenance mode and stop normal scanning.",
            "example": "enter-maintenance --reason calibration",
        },
        {
            "command": "exit-maintenance",
            "description": "Exit maintenance mode.",
            "example": "exit-maintenance",
        },
        {
            "command": "scan-health",
            "description": "Query lightweight scan, stream, memory, and control health.",
            "example": "scan-health",
        },
        {
            "command": "sensor-sample",
            "description": "Read the latest IMU, magnetometer and battery values (firmware v1.6.0+).",
            "example": "sensor-sample",
        },
        {
            "command": "task-list",
            "description": "List the scheduler's task table with per-task timing and CPU share.",
            "example": "task-list",
        },
        {
            "command": "crash-log",
            "description": "Show recorded panics/watchdog resets, with the faulting task and PC.",
            "example": "crash-log",
        },
        {
            "command": "health",
            "description": "Show device health: power-on hours, reset counts, OTA history, temperature.",
            "example": "health",
        },
        {
            "command": "service-list",
            "description": "List supervised services with state, restart count, and health failures.",
            "example": "service-list",
        },
        {
            "command": "service-restart",
            "description": "Restart one supervised service without rebooting the device.",
            "example": "service-restart --name imu",
        },
        {
            "command": "service-stop",
            "description": "Stop a supervised service until it is started again or the device reboots (firmware v1.19.0+).",
            "example": "service-stop --name imu",
        },
        {
            "command": "service-start",
            "description": "Start a service stopped with service-stop (firmware v1.19.0+).",
            "example": "service-start --name imu",
        },
        {
            "command": "task-stop",
            "description": "Stop a scheduler task until it is started again or the device reboots; protected tasks are refused (firmware v1.19.0+).",
            "example": "task-stop --name imu",
        },
        {
            "command": "task-start",
            "description": "Start a task stopped with task-stop (firmware v1.19.0+).",
            "example": "task-start --name imu",
        },
        {
            "command": "task-set-period",
            "description": "Change how often a task runs, in microseconds, or \"default\" to restore it; lasts until reboot (firmware v1.19.0+).",
            "example": "task-set-period --name imu --period-us 20000",
        },
        {
            "command": "thread-list",
            "description": "List FreeRTOS threads with priority, core, stack headroom and CPU share, plus per-core load (firmware v1.19.0+).",
            "example": "thread-list",
        },
        {
            "command": "sysmon",
            "description": "One snapshot of everything the system monitor shows: CPU, tasks, services, apps, memory, scan and threads (firmware v1.19.0+).",
            "example": "sysmon",
        },
        {
            "command": "dmesg",
            "description": "Tail the in-RAM kernel log ring (no flash reads).",
            "example": "dmesg",
        },
        {
            "command": "set-time",
            "description": "Set a device's clock to the given time (--force overrides an active NTP/Hub source).",
            "example": "set-time --epoch-ms 1780000000000 --force true",
        },
        {
            "command": "clock-sync",
            "description": "Re-sync the device clock now from its own source (the Gateway, else NTP, in WiFi mode; the Hub in ESP-NOW mode).",
            "example": "clock-sync",
        },
        {
            "command": "clock-status",
            "description": "Show the device clock: source, sync age, uncertainty and its clock settings.",
            "example": "clock-status",
        },
        {
            "command": "app-list",
            "description": "List installed on-device apps with state, time budget and measured cost.",
            "example": "app-list",
        },
        {
            "command": "app-revive",
            "description": "Clear a budget-overrun kill and restart the app.",
            "example": "app-revive --name heel_strike",
        },
        {
            "command": "app-stop",
            "description": "Pause an app until it is started again or the device reboots, keeping its memory and its on/off setting (firmware v1.19.0+).",
            "example": "app-stop --name heel_strike",
        },
        {
            "command": "app-start",
            "description": "Resume an app paused with app-stop (firmware v1.19.0+).",
            "example": "app-start --name heel_strike",
        },
        {
            "command": "app-reorder",
            "description": "Move a running app in the display order: lower wins shared OLED rows and the status LED (firmware v2.1.0+).",
            "example": "app-reorder --id heel_strike --to 0",
        },
        {
            "command": "app-events",
            "description": "Events emitted by apps since a sequence number, with a dropped count.",
            "example": "app-events --since-seq 0",
        },
        {
            "command": "app-list-packages",
            "description": "Installed app packages, which are on, and what each takes of the app pool.",
            "example": "app-list-packages",
        },
        {
            "command": "app-install",
            "description": "Install an uploaded .nha package into the registry.",
            "example": "app-install --path apps/heel_strike.nha",
        },
        {
            "command": "app-uninstall",
            "description": "Remove a package from the registry and delete its file.",
            "example": "app-uninstall --id heel_strike",
        },
        {
            "command": "app-activate",
            "description": "Turn an installed app on: it runs now and at every boot (needs maintenance mode).",
            "example": "app-activate --id heel_strike",
        },
        {
            "command": "app-deactivate",
            "description": "Turn an app off and free its resources, leaving it installed (needs maintenance mode).",
            "example": "app-deactivate --id heel_strike",
        },
        {
            "command": "app-verify",
            "description": "Re-hash an installed package and compare it with the index.",
            "example": "app-verify --id heel_strike",
        },
        {
            "command": "app-reindex",
            "description": "Rebuild the package index from the .nha files present.",
            "example": "app-reindex",
        },
        {
            "command": "capabilities",
            "description": "Report protocol, config schema hash, board features, and available subsystems.",
            "example": "capabilities",
        },
        {
            "command": "config-schema",
            "description": "Describe every configuration knob: path, type, range, and owning command.",
            "example": "config-schema",
        },
        {
            "command": "config-get",
            "description": "Read one configuration path, or all of them when no path is given.",
            "example": "config-get --path scan.target_fps",
        },
        {
            "command": "config-set",
            "description": "Write one configuration path; dispatches to the owning set_* handler.",
            "example": "config-set --path scan.target_fps --value 60",
        },
        {
            "command": "set-power-profile",
            "description": "Choose the idle CPU frequency policy (never applied while scanning).",
            "example": "set-power-profile --profile balanced",
        },
        {
            "command": "crash-clear",
            "description": "Erase the recorded crash ring and the stored core dump.",
            "example": "crash-clear",
        },
        {
            "command": "set-stream-buffer",
            "description": "Enable or disable the packet ring buffer and choose standard or extended depth.",
            "example": "set-stream-buffer --enabled true --mode extended",
        },
        {
            "command": "calibration-status",
            "description": "Query manual calibration status, coverage, and metadata.",
            "example": "calibration-status",
        },
        {
            "command": "calibration-enable",
            "description": "Enable the saved manual calibration profile.",
            "example": "calibration-enable",
        },
        {
            "command": "calibration-disable",
            "description": "Disable the saved manual calibration profile.",
            "example": "calibration-disable",
        },
        {
            "command": "calibration-clear-profile",
            "description": "Delete the saved calibration profile and all stored levels.",
            "example": "calibration-clear-profile",
        },
        {
            "command": "calibration-session-begin",
            "description": "Start a draft calibration session.",
            "example": "calibration-session-begin",
        },
        {
            "command": "calibration-session-abort",
            "description": "Abort the current draft calibration session.",
            "example": "calibration-session-abort",
        },
        {
            "command": "calibration-session-commit",
            "description": "Commit the current draft calibration session.",
            "example": "calibration-session-commit --auto-enable true",
        },
        {
            "command": "calibration-dump-tare",
            "description": "Dump the saved and draft tare baseline matrix cells.",
            "example": "calibration-dump-tare",
        },
        {
            "command": "calibration-dump-level",
            "description": "Dump one calibration level with saved and draft matrix cells.",
            "example": "calibration-dump-level --level 10",
        },
        {
            "command": "calibration-dump-fit",
            "description": "Dump every sensor's fitted coefficients (p = a + b*sqrt(x) + c*x) and fit result.",
            "example": "calibration-dump-fit",
        },
        {
            "command": "calibration-set-fit",
            "description": "Set the fit inputs: lowest level used, each ADC's readout curve (dV = c1*x + c2*x^2) and clip level.",
            "example": "calibration-set-fit --min-level 3 --adc1-c1 2.6657 --adc1-c2 -9.447e-05",
        },
        {
            "command": "calibration-set-reference",
            "description": "Set the pressure actually applied for one captured level (what the fit uses).",
            "example": "calibration-set-reference --level 10 --reference 10.12",
        },
        {
            "command": "calibration-delete-level",
            "description": "Delete one calibration level from the saved profile or current draft session.",
            "example": "calibration-delete-level --level 10",
        },
        {
            "command": "calibration-capture-cell",
            "description": "Capture one sensor into the current draft calibration session.",
            "example": "calibration-capture-cell --sensor-index 3 --level 10 --duration-ms 3000",
        },
        {
            "command": "calibration-capture-tare",
            "description": "Capture the no-load tare baseline into the current draft calibration session.",
            "example": "calibration-capture-tare --duration-ms 3000",
        },
        {
            "command": "calibration-capture-all",
            "description": "Capture all active sensors into the current draft calibration session.",
            "example": "calibration-capture-all --level 10 --reference 10.12 --duration-ms 10000",
        },
        {
            "command": "findme-discover",
            "description": "Run FindMe and attach to a New Horizons Gateway on the local network.",
            "example": "findme-discover",
        },
        {
            "command": "findme-switch-gateway",
            "description": "Ask the device to rerun FindMe with a preferred gateway claim.",
            "example": "findme-switch-gateway --preferred-gateway-id local-gateway --claim-id claim-1 --ttl-ms 30000",
        },
        {
            "command": "set-matrix-layout",
            "description": "Configure active analog and select pins.",
            "example": "set-matrix-layout --analog-pins 1,2,3 --select-pins 13,14,15",
        },
        {
            "command": "set-scan-timing",
            "description": "Configure matrix scan timing. WebUI offers 60/90 FPS presets; terminal can set custom values.",
            "example": "set-scan-timing --target-fps 75 --settle-us 20 --send-every-n-frames 2",
        },
        {
            "command": "set-charge-profile",
            "description": "Configure the charging profile. Profiles: ultra_slow (100mA), slow (200mA), balanced (250mA), fast (300mA), extreme (350mA).",
            "example": "set-charge-profile --profile balanced",
        },
        {
            "command": "power-set-state",
            "description": "Switch the device between normal mode and soft-off power states. Some boards use a remote-only soft-off UX.",
            "example": "power-set-state --state soft_off_auto",
        },
        {
            "command": "set-log",
            "description": "Configure device rolling log level and capacity.",
            "example": "set-log --enabled true --level info --mode standard",
        },
        {
            "command": "set-ota-config",
            "description": "Configure firmware updates: boot-time auto update, update channel (stable / beta), optional custom manifest URL.",
            "example": "set-ota-config --auto-apply-on-boot true --channel beta",
        },
        {
            "command": "set-indicators",
            "description": "Configure supported indicator hardware. Brightness expects decimal values such as 0.10, 0.35, 0.50, or 1.00.",
            "example": "set-indicators --external-led-mode enabled --preset solid_marker --external-led-color teal --brightness 0.35 --oled-mode auto --oled-page live_status",
        },
        {
            "command": "set-imu",
            "description": "Enable or disable the optional IMU service.",
            "example": "set-imu --enabled false",
        },
        {
            "command": "set-mag",
            "description": "Enable or disable the magnetometer (off by default; calibrate it from Maintenance) and set the calibration reminder in days (0 = never).",
            "example": "set-mag --enabled true --cal-interval-days 30",
        },
        {
            "command": "set-dev-mode",
            "description": "Turn developer mode on or off (persisted). While on, NH IDE can install and debug apps on the device and app log() lines appear as events.",
            "example": "set-dev-mode --enabled false",
        },
        {
            "command": "set-mag-calibration",
            "description": "Clear the magnetometer's hard/soft-iron calibration. Calibrating is done from Maintenance.",
            "example": "set-mag-calibration --clear true",
        },
        {
            "command": "io-config",
            "description": "Open the board-aware pin layout and overview helper in the terminal UI.",
            "example": "io-config",
        },
        {
            "command": "file-list",
            "description": "List maintenance files. Use --scope proc for live kernel state.",
            "example": "file-list --scope proc",
        },
        {
            "command": "file-read-begin",
            "description": "Begin a maintenance-mode file read.",
            "example": "file-read-begin --scope logs --path device.log",
        },
        {
            "command": "file-read-chunk",
            "description": "Read a maintenance-mode file chunk. The proc scope is readable outside maintenance.",
            "example": "file-read-chunk --scope proc --path tasks --offset 0 --length 1024",
        },
        {
            "command": "file-write-begin",
            "description": "Begin a maintenance-mode file write.",
            "example": "file-write-begin --scope user --path configs/profile.json --size 2 --sha256 deadbeef",
        },
        {
            "command": "file-write-chunk",
            "description": "Write a maintenance-mode file chunk.",
            "example": "file-write-chunk --scope user --path configs/profile.json --offset 0 --data 4e48",
        },
        {
            "command": "file-write-finish",
            "description": "Finish a maintenance-mode file write.",
            "example": "file-write-finish --scope user --path configs/profile.json",
        },
        {
            "command": "file-delete",
            "description": "Delete a maintenance file.",
            "example": "file-delete --scope user --path tmp/sample.csv",
        },
        {
            "command": "log-tail",
            "description": "Read the last N log lines.",
            "example": "log-tail --lines 50",
        },
        {
            "command": "log-clear",
            "description": "Clear device.log and device.log.1.",
            "example": "log-clear",
        },
        {
            "command": "reboot",
            "description": "Reboot the current system.",
            "example": "reboot",
        },
        {
            "command": "reboot-wifi-setup",
            "description": "Reboot into the Wi-Fi setup portal, as holding the action button at power-on does.",
            "example": "reboot-wifi-setup",
        },
    ]


def compile_terminal_command(command_line: str, device_commands: set[str] | None = None) -> dict[str, Any]:
    argv = shlex.split(command_line or "")
    if not argv:
        raise ValueError("empty_command")
    command = argv[0].strip().lower()
    args = argv[1:]

    simple_commands = {
        "status": "status",
        "check-update": "check_update",
        "apply-update": "apply_update",
        "exit-maintenance": "exit_maintenance",
        "scan-health": "scan_health",
        "sensor-sample": "sensor_sample",
        "battery-status": "battery_status",
        "storage-status": "storage_status",
        "calibration-status": "calibration_status",
        "calibration-enable": "calibration_enable",
        "calibration-disable": "calibration_disable",
        "calibration-clear-profile": "calibration_clear_profile",
        "calibration-session-begin": "calibration_session_begin",
        "calibration-session-abort": "calibration_session_abort",
        "calibration-dump-tare": "calibration_dump_tare",
        "calibration-dump-fit": "calibration_dump_fit",
        "findme-discover": "findme_discover",
        "log-clear": "log_clear",
        "reboot": "reboot",
        "reboot-wifi-setup": "reboot_wifi_setup",
        "task-list": "task_list",
        "thread-list": "thread_list",
        "sysmon": "sysmon",
        "service-list": "service_list",
        "crash-log": "crash_log",
        "crash-clear": "crash_clear",
        "health": "health",
        "dmesg": "dmesg",
        "clock-sync": "clock_sync",
        "clock-status": "clock_status",
        "capabilities": "capabilities",
        "commands": "commands",
        "config-schema": "config_schema",
        "app-list": "app_list",
        "app-list-packages": "app_list_packages",
        "app-view": "app_view",
        "app-reindex": "app_reindex",
    }
    if command in simple_commands:
        payload = {"command": simple_commands[command]}
        return {"command": payload["command"], "payload": payload, "argv": argv}

    if command == "enter-maintenance":
        parsed = _parse_options(args)
        payload = {"command": "enter_maintenance"}
        if "reason" in parsed:
            payload["reason"] = parsed["reason"]
        return {"command": "enter_maintenance", "payload": payload, "argv": argv}

    if command == "calibration-session-commit":
        parsed = _parse_options(args)
        payload = {
            "command": "calibration_session_commit",
            "auto_enable": _as_bool(parsed.get("auto_enable", "false")),
        }
        return {"command": "calibration_session_commit", "payload": payload, "argv": argv}

    if command == "calibration-dump-level":
        parsed = _parse_options(args)
        payload = {
            "command": "calibration_dump_level",
            "level": float(parsed["level"]),
        }
        return {"command": "calibration_dump_level", "payload": payload, "argv": argv}

    if command == "calibration-capture-tare":
        parsed = _parse_options(args)
        payload = {
            "command": "calibration_capture_tare",
            "duration_ms": int(parsed.get("duration_ms", 3000)),
        }
        return {"command": "calibration_capture_tare", "payload": payload, "argv": argv}

    if command == "calibration-delete-level":
        parsed = _parse_options(args)
        payload = {
            "command": "calibration_delete_level",
            "level": float(parsed["level"]),
        }
        return {"command": "calibration_delete_level", "payload": payload, "argv": argv}

    if command == "calibration-capture-cell":
        parsed = _parse_options(args)
        payload = {
            "command": "calibration_capture_cell",
            "sensor_index": int(parsed["sensor_index"]),
            "duration_ms": int(parsed.get("duration_ms", 3000)),
        }
        if "level" in parsed:
            payload["level"] = float(parsed["level"])
        if "reference" in parsed:
            payload["reference"] = float(parsed["reference"])
        return {"command": "calibration_capture_cell", "payload": payload, "argv": argv}

    if command == "calibration-capture-all":
        parsed = _parse_options(args)
        payload = {
            "command": "calibration_capture_all",
            "level": float(parsed["level"]),
            "duration_ms": int(parsed.get("duration_ms", 3000)),
        }
        if "reference" in parsed:
            payload["reference"] = float(parsed["reference"])
        return {"command": "calibration_capture_all", "payload": payload, "argv": argv}

    if command == "calibration-set-reference":
        parsed = _parse_options(args)
        payload = {
            "command": "calibration_set_reference",
            "level": float(parsed["level"]),
            "reference": float(parsed["reference"]),
        }
        return {"command": "calibration_set_reference", "payload": payload, "argv": argv}

    if command == "calibration-set-fit":
        parsed = _parse_options(args)
        keys = ("min_level", "adc1_c1", "adc1_c2", "adc2_c1", "adc2_c2", "adc1_clip_mv", "adc2_clip_mv")
        payload = {"command": "calibration_set_fit"}
        for key in keys:
            if key in parsed:
                payload[key] = float(parsed[key])
        if len(payload) == 1:
            raise ValueError("fit_setting_required")
        return {"command": "calibration_set_fit", "payload": payload, "argv": argv}

    if command == "set-matrix-layout":
        parsed = _parse_options(args)
        analog_pins = parsed.get("analog_pins", "")
        select_pins = parsed.get("select_pins", "")
        payload = {
            "command": "set_matrix_layout",
            "analog_pins": _parse_csv_ints(analog_pins),
            "select_pins": _parse_csv_ints(select_pins),
        }
        return {"command": "set_matrix_layout", "payload": payload, "argv": argv}

    if command == "set-scan-timing":
        parsed = _parse_options(args)
        payload = {"command": "set_scan_timing"}
        if "target_fps" in parsed:
            payload["target_fps"] = int(parsed["target_fps"])
        if "settle_us" in parsed:
            payload["settle_us"] = int(parsed["settle_us"])
        if "send_every_n_frames" in parsed:
            payload["send_every_n_frames"] = int(parsed["send_every_n_frames"])
        if len(payload) == 1:
            raise ValueError("scan_timing_option_required")
        return {"command": "set_scan_timing", "payload": payload, "argv": argv}

    if command == "set-stream-buffer":
        parsed = _parse_options(args)
        mode = parsed.get("mode", "standard")
        if mode not in {"standard", "extended"}:
            raise ValueError("invalid_stream_buffer_mode")
        payload = {
            "command": "set_stream_buffer",
            "enabled": _as_bool(parsed.get("enabled", "true")),
            "mode": mode,
        }
        return {"command": "set_stream_buffer", "payload": payload, "argv": argv}

    if command == "set-charge-profile":
        parsed = _parse_options(args)
        profile = parsed.get("profile", "balanced")
        if profile not in {"ultra_slow", "slow", "balanced", "fast", "extreme"}:
            raise ValueError("invalid_charge_profile")
        payload = {"command": "set_charge_profile", "profile": profile}
        return {"command": "set_charge_profile", "payload": payload, "argv": argv}

    if command == "power-set-state":
        parsed = _parse_options(args)
        state = parsed.get("state", "soft_off_auto")
        if state not in {"normal", "soft_off_auto", "soft_off_battery", "soft_off_charging"}:
            raise ValueError("invalid_power_state")
        payload = {"command": "power_set_state", "state": state}
        return {"command": "power_set_state", "payload": payload, "argv": argv}

    if command == "set-log":
        parsed = _parse_options(args)
        mode = parsed.get("mode", "standard")
        payload = {
            "command": "set_log",
            "enabled": _as_bool(parsed.get("enabled", "true")),
            "level": parsed.get("level", "error"),
            "mode": mode,
            "max_bytes": int(parsed.get("max_bytes", 24576 if mode == "extended" else 12288)),
        }
        return {"command": "set_log", "payload": payload, "argv": argv}

    if command == "set-ota-config":
        parsed = _parse_options(args)
        payload = {
            "command": "set_ota_config",
            "auto_apply_on_boot": _as_bool(parsed.get("auto_apply_on_boot", "false")),
        }
        # Only what was given: on firmware with update channels a present
        # manifest_url (even empty) replaces the custom URL, so leaving it
        # out is what keeps the current one.
        if parsed.get("manifest_url"):
            payload["manifest_url"] = parsed["manifest_url"]
        if "channel" in parsed:
            channel = str(parsed["channel"]).strip().lower()
            if channel not in ("stable", "beta"):
                raise ValueError("invalid_update_channel")
            payload["channel"] = channel
        return {"command": "set_ota_config", "payload": payload, "argv": argv}

    if command == "findme-switch-gateway":
        parsed = _parse_options(args)
        payload = {
            "command": "findme_switch_gateway",
            "preferred_gateway_id": parsed["preferred_gateway_id"],
            "claim_id": parsed.get("claim_id", ""),
            "ttl_ms": int(parsed.get("ttl_ms", 30000)),
        }
        return {"command": "findme_switch_gateway", "payload": payload, "argv": argv}

    if command == "set-indicators":
        parsed = _parse_options(args)
        payload: dict[str, Any] = {"command": "set_indicators"}
        external: dict[str, Any] = {}
        oled: dict[str, Any] = {}
        if "external_led_mode" in parsed:
            mode = parsed["external_led_mode"]
            if mode not in {"off", "enabled"}:
                raise ValueError("invalid_external_led_mode")
            external["mode"] = mode
        if "preset" in parsed:
            external["preset"] = parsed["preset"]
        if "external_led_color" in parsed:
            external["color"] = parsed["external_led_color"]
        if "brightness" in parsed:
            external["brightness"] = float(parsed["brightness"])
        if "oled_mode" in parsed:
            mode = parsed["oled_mode"]
            if mode not in {"off", "auto", "enabled"}:
                raise ValueError("invalid_oled_mode")
            oled["mode"] = mode
        if "oled_page" in parsed:
            oled["page"] = parsed["oled_page"]
        if "oled_update_hz" in parsed:
            oled["update_hz"] = int(parsed["oled_update_hz"])
        if "oled_contrast" in parsed:
            oled["contrast"] = int(parsed["oled_contrast"])
        if external:
            payload["external_led"] = external
        if oled:
            payload["oled"] = oled
        if len(payload) == 1:
            raise ValueError("indicator_option_required")
        return {"command": "set_indicators", "payload": payload, "argv": argv}

    if command == "set-imu":
        parsed = _parse_options(args)
        payload = {
            "command": "set_imu",
            "enabled": _as_bool(parsed.get("enabled", "true")),
        }
        return {"command": "set_imu", "payload": payload, "argv": argv}

    if command == "set-dev-mode":
        parsed = _parse_options(args)
        if "enabled" not in parsed:
            raise ValueError("set_dev_mode_requires_enabled")
        payload = {"command": "set_dev_mode", "enabled": _as_bool(parsed["enabled"])}
        return {"command": "set_dev_mode", "payload": payload, "argv": argv}

    if command == "set-mag":
        parsed = _parse_options(args)
        payload = {"command": "set_mag"}
        if "enabled" in parsed:
            payload["enabled"] = _as_bool(parsed["enabled"])
        if "cal_interval_days" in parsed:
            payload["cal_interval_days"] = int(parsed["cal_interval_days"])
        if len(payload) == 1:
            raise ValueError("set_mag_requires_enabled_or_cal_interval_days")
        return {"command": "set_mag", "payload": payload, "argv": argv}

    if command == "set-mag-calibration":
        parsed = _parse_options(args)
        if not _as_bool(parsed.get("clear", "false")):
            raise ValueError("set_mag_calibration_terminal_only_clears")
        payload = {"command": "set_mag_calibration", "clear": True}
        return {"command": "set_mag_calibration", "payload": payload, "argv": argv}

    if command == "file-list":
        parsed = _parse_options(args)
        payload = {"command": "file_list"}
        _add_scope(payload, parsed)
        return {"command": "file_list", "payload": payload, "argv": argv}

    if command == "file-read-begin":
        parsed = _parse_options(args)
        payload = {"command": "file_read_begin", "path": parsed["path"]}
        _add_scope(payload, parsed)
        return {"command": "file_read_begin", "payload": payload, "argv": argv}

    if command == "file-read-chunk":
        parsed = _parse_options(args)
        payload = {
            "command": "file_read_chunk",
            "path": parsed["path"],
            "offset": int(parsed.get("offset", 0)),
            "length": int(parsed.get("length", 1024)),
        }
        _add_scope(payload, parsed)
        return {"command": "file_read_chunk", "payload": payload, "argv": argv}

    if command == "file-write-begin":
        parsed = _parse_options(args)
        payload = {
            "command": "file_write_begin",
            "path": parsed["path"],
            "size": int(parsed["size"]),
            "sha256": parsed.get("sha256", ""),
        }
        _add_scope(payload, parsed)
        return {"command": "file_write_begin", "payload": payload, "argv": argv}

    if command == "file-write-chunk":
        parsed = _parse_options(args)
        payload = {
            "command": "file_write_chunk",
            "path": parsed["path"],
            "offset": int(parsed.get("offset", 0)),
            "data": parsed.get("data", parsed.get("data_hex", "")),
        }
        _add_scope(payload, parsed)
        return {"command": "file_write_chunk", "payload": payload, "argv": argv}

    if command == "file-write-finish":
        parsed = _parse_options(args)
        payload = {"command": "file_write_finish", "path": parsed["path"]}
        # Optional: the firmware re-hashes and deletes the file on a mismatch.
        if "sha256" in parsed:
            payload["sha256"] = parsed["sha256"]
        _add_scope(payload, parsed)
        return {"command": "file_write_finish", "payload": payload, "argv": argv}

    if command == "file-delete":
        parsed = _parse_options(args)
        payload = {"command": "file_delete", "path": parsed["path"]}
        _add_scope(payload, parsed)
        return {"command": "file_delete", "payload": payload, "argv": argv}

    if command in ("service-restart", "service-stop", "service-start", "task-stop", "task-start"):
        parsed = _parse_options(args)
        resolved = command.replace("-", "_")
        payload = {"command": resolved, "name": parsed["name"]}
        return {"command": resolved, "payload": payload, "argv": argv}

    if command == "task-set-period":
        parsed = _parse_options(args)
        raw = str(parsed.get("period_us", "")).strip()
        if not raw:
            raise ValueError("period_us_required")
        # "default" restores the task's own period; anything else is a number.
        period: int | str = "default" if raw == "default" else int(raw)
        payload = {"command": "task_set_period", "name": parsed["name"], "period_us": period}
        return {"command": "task_set_period", "payload": payload, "argv": argv}

    if command == "config-get":
        parsed = _parse_options(args)
        payload = {"command": "config_get"}
        # No --path means "dump every value"; the firmware treats an absent
        # path exactly that way, so don't invent a default here.
        if "path" in parsed:
            payload["path"] = parsed["path"]
        return {"command": "config_get", "payload": payload, "argv": argv}

    if command == "config-set":
        parsed = _parse_options(args)
        payload = {"command": "config_set", "path": parsed["path"], "value": parsed["value"]}
        return {"command": "config_set", "payload": payload, "argv": argv}

    if command == "set-time":
        parsed = _parse_options(args)
        raw = parsed.get("epoch_ms", parsed.get("epoch"))
        if raw is None:
            raise ValueError("epoch_ms_required")
        # A string, not a JSON number: the firmware reads it with its string
        # extractor because a millisecond epoch overflows its 32-bit ints.
        payload = {"command": "set_time", "epoch_ms": str(int(raw))}
        if "force" in parsed:
            payload["force"] = _as_bool(parsed["force"])
        return {"command": "set_time", "payload": payload, "argv": argv}

    if command == "set-power-profile":
        parsed = _parse_options(args)
        payload = {"command": "set_power_profile", "profile": parsed["profile"]}
        return {"command": "set_power_profile", "payload": payload, "argv": argv}

    if command in ("app-revive", "app-stop", "app-start"):
        parsed = _parse_options(args)
        resolved = command.replace("-", "_")
        payload = {"command": resolved, "name": parsed["name"]}
        return {"command": resolved, "payload": payload, "argv": argv}

    if command == "app-reorder":
        parsed = _parse_options(args)
        payload = {"command": "app_reorder", "id": parsed["id"], "to": int(parsed.get("to", 0))}
        return {"command": "app_reorder", "payload": payload, "argv": argv}

    if command == "app-events":
        parsed = _parse_options(args)
        payload = {"command": "app_events"}
        if "since_seq" in parsed:
            payload["since_seq"] = int(parsed["since_seq"])
        if "limit" in parsed:
            payload["limit"] = int(parsed["limit"])
        return {"command": "app_events", "payload": payload, "argv": argv}

    if command == "app-install":
        parsed = _parse_options(args)
        payload = {"command": "app_install", "path": parsed["path"]}
        if "sha256" in parsed:
            payload["sha256"] = parsed["sha256"]
        if "replace" in parsed:
            payload["replace"] = _as_bool(parsed["replace"])
        return {"command": "app_install", "payload": payload, "argv": argv}

    if command == "app-uninstall":
        parsed = _parse_options(args)
        payload = {"command": "app_uninstall", "id": parsed["id"]}
        if "keep_file" in parsed:
            payload["keep_file"] = _as_bool(parsed["keep_file"])
        return {"command": "app_uninstall", "payload": payload, "argv": argv}

    if command == "app-activate":
        parsed = _parse_options(args)
        payload = {"command": "app_activate", "id": parsed["id"]}
        if "slot" in parsed:
            payload["slot"] = int(parsed["slot"])
        return {"command": "app_activate", "payload": payload, "argv": argv}

    if command == "app-deactivate":
        parsed = _parse_options(args)
        # Firmware v2.1.0 names apps by id only; --slot still reaches older
        # firmware, which picked the app by its slot.
        payload = {"command": "app_deactivate"}
        if "id" in parsed:
            payload["id"] = parsed["id"]
        if "slot" in parsed:
            payload["slot"] = int(parsed["slot"])
        if "id" not in payload and "slot" not in payload:
            raise ValueError("id_or_slot_required")
        return {"command": "app_deactivate", "payload": payload, "argv": argv}

    if command == "app-verify":
        parsed = _parse_options(args)
        payload = {"command": "app_verify", "id": parsed["id"]}
        return {"command": "app_verify", "payload": payload, "argv": argv}

    if command == "log-tail":
        parsed = _parse_options(args)
        payload = {"command": "log_tail", "max_lines": int(parsed.get("lines", parsed.get("max_lines", 50)))}
        return {"command": "log_tail", "payload": payload, "argv": argv}

    # A command the device lists but this file has no parser for (added to
    # the firmware after this Desktop): `--key value` pairs become payload
    # fields, with numbers and true/false converted.
    generic = command.replace("-", "_")
    if device_commands and generic in device_commands:
        payload: dict[str, Any] = {"command": generic}
        for key, value in _parse_options(args).items():
            payload[key] = _coerce_scalar(value)
        return {"command": generic, "payload": payload, "argv": argv}

    raise ValueError("unknown_command")


def _coerce_scalar(value: str) -> Any:
    # Strict on purpose: "0123", "1e3", "nan" stay strings, so ids and
    # paths that merely look numeric are not mangled.
    lowered = value.strip().lower()
    if lowered in ("true", "false"):
        return lowered == "true"
    if _INT_RE.fullmatch(value):
        return int(value)
    if _FLOAT_RE.fullmatch(value):
        return float(value)
    return value


_INT_RE = re.compile(r"-?(0|[1-9][0-9]*)")
_FLOAT_RE = re.compile(r"-?(0|[1-9][0-9]*)\.[0-9]+")


def _parse_options(args: list[str]) -> dict[str, str]:
    parsed: dict[str, str] = {}
    idx = 0
    while idx < len(args):
        token = args[idx]
        if not token.startswith("--"):
            raise ValueError("unexpected_argument")
        key = token[2:].replace("-", "_")
        if idx + 1 >= len(args):
            raise ValueError("missing_option_value")
        parsed[key] = args[idx + 1]
        idx += 2
    return parsed


def _parse_csv_ints(value: str) -> list[int]:
    return [int(part.strip()) for part in value.split(",") if part.strip()]


def _add_scope(payload: dict[str, Any], parsed: dict[str, str]) -> None:
    if "scope" in parsed:
        payload["scope"] = parsed["scope"]


def _as_bool(value: str | bool) -> bool:
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in {"1", "true", "yes", "on", "enabled"}
