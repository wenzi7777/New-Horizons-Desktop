import re
import shlex
import sys
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
BACKEND_ROOT = ROOT / "backend"
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from newhorizons_backend.terminal import compile_terminal_command, terminal_help_items, validate_device_command_payload  # noqa: E402


TERMINAL_PAGE = ROOT / "frontend" / "src" / "pages" / "TerminalPage.tsx"
# COMMAND_BLOCKS and the builder <-> command line helpers live here.
TERMINAL_COMMANDS = ROOT / "frontend" / "src" / "lib" / "terminalCommands.ts"
BOARD_PROFILE = ROOT / "frontend" / "src" / "lib" / "boardProfile.ts"


# Blocks whose params are all optional but need at least one of them.
EITHER_OR_PARAM_COMMANDS: dict[str, str] = {}


def command_blocks_from_source() -> list[dict]:
    """Reads COMMAND_BLOCKS out of terminalCommands.ts as plain text.

    Each block is split at `command: "`, each param at `key: "` (option entries
    use `labelKey`/`value`, so they stay inside their param's slice).
    """
    source = TERMINAL_COMMANDS.read_text(encoding="utf-8")
    start = source.index("export const COMMAND_BLOCKS")
    body = source[start:source.index("\n];", start)]
    blocks = []
    for chunk in re.split(r'\bcommand: "', body)[1:]:
        name = chunk.split('"', 1)[0]
        params = []
        for part in re.split(r'\bkey: "', chunk)[1:]:
            default = re.search(r'\bdefaultValue: "([^"]*)"', part)
            placeholder = re.search(r'\bplaceholder: "([^"]*)"', part)
            params.append({
                "key": part.split('"', 1)[0],
                "required": "required: true" in part,
                "default": default.group(1) if default else None,
                "placeholder": placeholder.group(1) if placeholder else None,
            })
        blocks.append({"command": name, "params": params})
    return blocks


class DeviceCommandValidationTest(unittest.TestCase):
    def test_every_command_block_compiles_with_its_defaults(self):
        # What Run sends for a block straight after selecting it (defaults
        # only) must compile and validate on the backend. A required param
        # with no default borrows its placeholder; board-aware defaults
        # (pins, manifest URL) come from boardProfile.ts and are not here.
        blocks = command_blocks_from_source()
        self.assertGreater(len(blocks), 60)
        compiled = 0
        for block in blocks:
            if block["command"] in {"io-config", "visualize-io"}:
                continue
            parts = [block["command"]]
            runnable = True
            for param in block["params"]:
                value = param["default"] or (param["placeholder"] if param["required"] else None)
                if param["required"] and not value:
                    runnable = False
                if value:
                    parts += [f"--{param['key']}", shlex.quote(value)]
            if not runnable:
                continue
            line = " ".join(parts)
            with self.subTest(line=line):
                if block["command"] in EITHER_OR_PARAM_COMMANDS:
                    # The builder cannot mark "one of these" as required.
                    with self.assertRaisesRegex(ValueError, EITHER_OR_PARAM_COMMANDS[block["command"]]):
                        compile_terminal_command(line)
                    continue
                validate_device_command_payload(compile_terminal_command(line)["payload"])
                compiled += 1
        self.assertGreater(compiled, 55)

    def test_terminal_command_builder_covers_every_help_command(self):
        source = TERMINAL_COMMANDS.read_text(encoding="utf-8")
        block_commands = set()
        for line in source.splitlines():
            marker = 'command: "'
            if marker in line:
                block_commands.add(line.split(marker, 1)[1].split('"', 1)[0])

        help_commands = {entry["command"] for entry in terminal_help_items() if entry["command"] != "io-config"}

        self.assertFalse({"calibration-sample-cell", "calibration-sample-all", "calibration-save", "set-filter"} & block_commands)
        self.assertTrue(help_commands.issubset(block_commands))

    def test_memory_status_is_allowed(self):
        payload = validate_device_command_payload({"command": "memory_status", "request_id": "req-memory"})

        self.assertEqual(payload["command"], "memory_status")
        self.assertEqual(payload["request_id"], "req-memory")

    def test_scan_health_is_allowed_and_compiles_from_terminal(self):
        payload = validate_device_command_payload({"command": "scan_health", "request_id": "req-health"})
        compiled = compile_terminal_command("scan-health")

        self.assertEqual(payload["command"], "scan_health")
        self.assertEqual(payload["request_id"], "req-health")
        self.assertEqual(compiled["payload"]["command"], "scan_health")

    def test_storage_status_is_allowed_and_compiles_from_terminal(self):
        payload = validate_device_command_payload({"command": "storage_status", "request_id": "req-storage"})
        compiled = compile_terminal_command("storage-status")

        self.assertEqual(payload["command"], "storage_status")
        self.assertEqual(payload["request_id"], "req-storage")
        self.assertEqual(compiled["payload"]["command"], "storage_status")

    def test_manual_calibration_commands_are_allowed_and_compile_from_terminal(self):
        for command in (
            "calibration_status",
            "calibration_enable",
            "calibration_disable",
            "calibration_clear_profile",
            "calibration_session_begin",
            "calibration_session_abort",
            "calibration_session_commit",
            "calibration_dump_tare",
            "calibration_dump_level",
            "calibration_delete_level",
            "calibration_capture_tare",
            "calibration_capture_cell",
            "calibration_capture_all",
        ):
            with self.subTest(command=command):
                payload = validate_device_command_payload({"command": command, "request_id": f"req-{command}"})
                self.assertEqual(payload["command"], command)

        dump_tare = compile_terminal_command("calibration-dump-tare")
        dump_level = compile_terminal_command("calibration-dump-level --level 10")
        delete_level = compile_terminal_command("calibration-delete-level --level 10")
        capture_tare = compile_terminal_command("calibration-capture-tare --duration-ms 2500")
        capture_cell = compile_terminal_command("calibration-capture-cell --sensor-index 3 --level 10 --duration-ms 2500")
        capture_all = compile_terminal_command("calibration-capture-all --level 10 --duration-ms 2500")
        session_begin = compile_terminal_command("calibration-session-begin")
        session_commit = compile_terminal_command("calibration-session-commit --auto-enable true")

        self.assertEqual(dump_tare["payload"]["command"], "calibration_dump_tare")
        self.assertEqual(dump_level["payload"]["command"], "calibration_dump_level")
        self.assertEqual(delete_level["payload"]["command"], "calibration_delete_level")
        self.assertEqual(capture_tare["payload"]["command"], "calibration_capture_tare")
        self.assertEqual(capture_tare["payload"]["duration_ms"], 2500)
        self.assertEqual(capture_cell["payload"]["command"], "calibration_capture_cell")
        self.assertEqual(capture_cell["payload"]["sensor_index"], 3)
        self.assertEqual(capture_all["payload"]["command"], "calibration_capture_all")
        self.assertEqual(session_begin["payload"]["command"], "calibration_session_begin")
        self.assertEqual(session_commit["payload"]["command"], "calibration_session_commit")
        self.assertEqual(session_commit["payload"]["auto_enable"], True)

    def test_charge_profile_is_allowed_and_compiles_from_terminal(self):
        payload = validate_device_command_payload({"command": "set_charge_profile", "profile": "balanced", "request_id": "req-charge"})
        compiled = compile_terminal_command("set-charge-profile --profile fast")

        self.assertEqual(payload["command"], "set_charge_profile")
        self.assertEqual(payload["profile"], "balanced")
        self.assertEqual(compiled["payload"]["command"], "set_charge_profile")
        self.assertEqual(compiled["payload"]["profile"], "fast")

        for invalid_profile in ("compatible", "tiny", "max", "safe_default", "fast_800mah_only"):
            with self.subTest(profile=invalid_profile):
                with self.assertRaisesRegex(ValueError, "invalid_charge_profile"):
                    compile_terminal_command(f"set-charge-profile --profile {invalid_profile}")

    def test_battery_profile_command_requires_positive_capacity_and_supported_current(self):
        payload = validate_device_command_payload({"command": "set_battery_profile", "capacity_mah": 400, "max_charge_current_ma": 230})

        self.assertEqual(payload["command"], "set_battery_profile")
        self.assertEqual(payload["capacity_mah"], 400)
        self.assertEqual(payload["max_charge_current_ma"], 230)
        for capacity, current in ((0, 100), (400, 355), (400, 235), (400, 230.9), (True, 100), (400, True), ("400", 230), (400, "230.9")):
            with self.subTest(capacity=capacity, current=current):
                with self.assertRaisesRegex(ValueError, "invalid_battery_profile"):
                    validate_device_command_payload({"command": "set_battery_profile", "capacity_mah": capacity, "max_charge_current_ma": current})

    def test_battery_detection_command_is_no_longer_accepted(self):
        # The battery is set by hand; firmware v1.10.0 dropped the command.
        with self.assertRaisesRegex(ValueError, "unknown_command"):
            validate_device_command_payload({"command": "detect_battery_profile"})

    def test_battery_gauge_resync_command_is_allowed_without_manual_fields(self):
        payload = validate_device_command_payload(
            {"command": "resync_battery_gauge", "request_id": "req-battery-resync"}
        )

        self.assertEqual(payload["command"], "resync_battery_gauge")
        self.assertEqual(payload["request_id"], "req-battery-resync")

    def test_action_button_command_is_allowed_with_both_gestures(self):
        payload = validate_device_command_payload(
            {
                "command": "set_action_button",
                "short_press": "identify",
                "long_press": "soft_off",
                "request_id": "req-action-button",
            }
        )

        self.assertEqual(payload["command"], "set_action_button")
        self.assertEqual(payload["short_press"], "identify")
        self.assertEqual(payload["long_press"], "soft_off")

    def test_board_profile_lists_v21_gcu_lts_manifest_track(self):
        source = BOARD_PROFILE.read_text(encoding="utf-8")

        self.assertIn('const V21_GCU_HARDWARE_MODEL = "TIA-CTL v2.1 GCU LTS";', source)
        self.assertIn('wikiSlug: "vd-ctl-r-v2-1-gcu-lts"', source)
        self.assertIn('manifestBaseUrl: "https://raw.githubusercontent.com/wenzi7777/New-Horizons-OS/main/releases/arduino-gcu-v21-lts"', source)

    def test_backend_board_profile_recognizes_v20f_like_v15f_with_its_own_manifest(self):
        from newhorizons_backend.board_profile import board_profile_for_hardware_model

        v20 = board_profile_for_hardware_model("TIA-CTL v2.0.F 2026.10")
        v15 = board_profile_for_hardware_model("TIA-CTL v1.5.F 2026.7")

        self.assertEqual(v20["hardware_model"], "TIA-CTL v2.0.F 2026.10")
        # Manifests keep the pre-rename name, so the legacy spelling must resolve too.
        for legacy in ("VD-CTL/R v2.0.F 2026.10", "TIA-CTL/R v2.0.F 2026.10"):
            self.assertEqual(board_profile_for_hardware_model(legacy)["hardware_model"], "TIA-CTL v2.0.F 2026.10")
        self.assertEqual(v20["default_analog_pins"], v15["default_analog_pins"])
        self.assertEqual(v20["default_select_pins"], v15["default_select_pins"])
        self.assertEqual(v20["external_led_count"], 9)
        self.assertTrue(v20["default_manifest_url"].endswith("/arduino-v20f-latest.json"))

    def test_backend_board_profile_recognizes_v15f_local_hardware_capabilities(self):
        from newhorizons_backend.board_profile import board_profile_for_hardware_model

        profile = board_profile_for_hardware_model("TIA-CTL v1.5.F 2026.7")

        self.assertEqual(profile["hardware_model"], "TIA-CTL v1.5.F 2026.7")
        # Older firmware reports VD-CTL/R (before v1.8.0) or TIA-CTL/R (v1.8.0).
        for legacy in ("VD-CTL/R v1.5.F 2026.7", "TIA-CTL/R v1.5.F 2026.7"):
            self.assertEqual(board_profile_for_hardware_model(legacy)["hardware_model"], "TIA-CTL v1.5.F 2026.7")
        self.assertTrue(profile["supports_external_led"])
        self.assertTrue(profile["supports_oled"])
        self.assertTrue(profile["supports_charge_control"])
        self.assertEqual(profile["power_ux"], "local_button")

    def test_backend_board_profile_does_not_mistake_v22c_gcu_lts_for_a_v1_board(self):
        """v2.2.C used to fall through to the v1.0.F default, which claims a charger,
        an OLED, an external LED strip and a local power button it does not have."""
        from newhorizons_backend.board_profile import board_profile_for_hardware_model

        profile = board_profile_for_hardware_model("VD-CTL/R v2.2.C GCU LTS")

        self.assertEqual(profile["hardware_model"], "TIA-CTL v2.2.C GCU LTS")
        self.assertFalse(profile["supports_charge_control"])
        self.assertFalse(profile["supports_oled"])
        self.assertFalse(profile["supports_external_led"])
        self.assertFalse(profile["supports_local_button_wake"])
        self.assertEqual(profile["power_ux"], "remote_only")

    def test_board_profile_lists_v22c_gcu_lts_manifest_track(self):
        source = BOARD_PROFILE.read_text(encoding="utf-8")

        self.assertIn('const V22C_GCU_HARDWARE_MODEL = "TIA-CTL v2.2.C GCU LTS";', source)
        self.assertIn('wikiSlug: "vd-ctl-r-v2-2-c-gcu-lts"', source)
        self.assertIn(
            'manifestBaseUrl: "https://raw.githubusercontent.com/wenzi7777/New-Horizons-OS/main/releases/arduino-gcu-v22c-lts"',
            source,
        )

    def test_v15f_visual_io_uses_its_own_board_art_and_14_by_14_pin_layout(self):
        """The v1.5.F editor must never silently fall back to the v1.0.F board picture or 10-pin layout."""
        source = BOARD_PROFILE.read_text(encoding="utf-8")
        v15_profile = source.split("const V15F_PROFILE: BoardProfile = {", 1)[1].split("\n};", 1)[0]

        self.assertIn("VDCTLRv15F20267OVERVIEW.png", source)
        self.assertIn("overviewAsset: v15fOverviewAsset", v15_profile)
        self.assertIn("analogPinSlots: V15F_ANALOG_PIN_SLOTS", v15_profile)
        self.assertIn("digitalPinSlots: V15F_DIGITAL_PIN_SLOTS", v15_profile)
        self.assertIn("defaultAnalogPins: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]", v15_profile)
        self.assertIn("defaultSelectPins: [17, 18, 21, 26, 47, 33, 34, 48, 35, 36, 37, 38, 39, 45]", v15_profile)

    def test_v15f_visual_io_uses_expanded_pin_headings_and_top_down_digital_order(self):
        source = BOARD_PROFILE.read_text(encoding="utf-8")
        v15_profile = source.split("const V15F_PROFILE: BoardProfile = {", 1)[1].split("\n};", 1)[0]
        v15_digital_slots = source.split("const V15F_DIGITAL_PIN_SLOTS: BoardPinSlot[] = [", 1)[1].split("\n];", 1)[0]

        self.assertIn('analogPinHeading: "Analog Pins"', v15_profile)
        self.assertIn('digitalPinHeading: "Digital Pins"', v15_profile)
        self.assertLess(v15_digital_slots.index('{ label: "5V" }'), v15_digital_slots.index('{ label: "D0", gpio: 17, role: "select" }'))
        self.assertLess(v15_digital_slots.index('{ label: "GND" }'), v15_digital_slots.index('{ label: "D0", gpio: 17, role: "select" }'))

    def test_recovery_update_commands_are_removed_from_terminal(self):
        removed_commands = (
            "check_os_release",
            "write_os",
            "check_recovery_release",
            "write_recovery",
            "reboot_to_os",
            "reboot_to_recovery",
            "release_recovery_resources",
        )
        for command in removed_commands:
            with self.subTest(command=command):
                with self.assertRaisesRegex(ValueError, "unknown_command"):
                    validate_device_command_payload({"command": command, "request_id": "req-old"})

        for command_line in ("check-os-release", "write-os", "check-recovery-release", "write-recovery", "reboot-to-os", "reboot-to-recovery", "boot-minimal"):
            with self.subTest(command_line=command_line):
                with self.assertRaisesRegex(ValueError, "unknown_command"):
                    compile_terminal_command(command_line)

    def test_arduino_update_commands_are_allowed_and_compile_from_terminal(self):
        check_payload = validate_device_command_payload({"command": "check_update", "request_id": "req-check"})
        apply_payload = validate_device_command_payload({"command": "apply_update", "request_id": "req-apply"})
        compiled_check = compile_terminal_command("check-update")
        compiled_apply = compile_terminal_command("apply-update")

        self.assertEqual(check_payload["command"], "check_update")
        self.assertEqual(apply_payload["command"], "apply_update")
        self.assertEqual(compiled_check["payload"]["command"], "check_update")
        self.assertEqual(compiled_apply["payload"]["command"], "apply_update")

    def test_service_control_is_not_exposed_by_default(self):
        with self.assertRaisesRegex(ValueError, "unknown_command"):
            validate_device_command_payload({
                "command": "service_control",
                "service": "matrix_scan",
                "action": "restart",
                "request_id": "req-service",
            })

        with self.assertRaisesRegex(ValueError, "unknown_command"):
            compile_terminal_command("service-control --service matrix_scan --action restart")

    def test_scan_timing_compiles_full_runtime_controls(self):
        compiled = compile_terminal_command("set-scan-timing --target-fps 75 --settle-us 18 --send-every-n-frames 3")

        self.assertEqual(compiled["payload"]["command"], "set_scan_timing")
        self.assertEqual(compiled["payload"]["target_fps"], 75)
        self.assertEqual(compiled["payload"]["settle_us"], 18)
        self.assertEqual(compiled["payload"]["send_every_n_frames"], 3)

    def test_set_imu_compiles_enabled_flag(self):
        compiled = compile_terminal_command("set-imu --enabled false")
        payload = validate_device_command_payload(compiled["payload"])

        self.assertEqual(compiled["payload"], {"command": "set_imu", "enabled": False})
        self.assertEqual(payload["command"], "set_imu")

    def test_set_dev_mode_compiles_and_requires_enabled(self):
        compiled = compile_terminal_command("set-dev-mode --enabled true")
        payload = validate_device_command_payload(compiled["payload"])

        self.assertEqual(compiled["payload"], {"command": "set_dev_mode", "enabled": True})
        self.assertEqual(payload["command"], "set_dev_mode")
        with self.assertRaises(ValueError):
            compile_terminal_command("set-dev-mode")

    def test_set_stream_buffer_compiles_mode_and_enabled_flag(self):
        compiled = compile_terminal_command("set-stream-buffer --enabled true --mode extended")
        payload = validate_device_command_payload(compiled["payload"])

        self.assertEqual(compiled["payload"]["command"], "set_stream_buffer")
        self.assertTrue(compiled["payload"]["enabled"])
        self.assertEqual(compiled["payload"]["mode"], "extended")
        self.assertEqual(payload["command"], "set_stream_buffer")

    def test_set_log_defaults_to_error_and_new_capacity_limits(self):
        compiled = compile_terminal_command("set-log")
        payload = validate_device_command_payload(compiled["payload"])

        self.assertEqual(compiled["payload"]["command"], "set_log")
        self.assertTrue(compiled["payload"]["enabled"])
        self.assertEqual(compiled["payload"]["level"], "error")
        self.assertEqual(compiled["payload"]["mode"], "standard")
        self.assertEqual(compiled["payload"]["max_bytes"], 12288)
        self.assertEqual(payload["command"], "set_log")

        extended = compile_terminal_command("set-log --mode extended")
        self.assertEqual(extended["payload"]["max_bytes"], 24576)

    def test_terminal_wait_for_result_keeps_stream_buffer_and_storage_status_fallbacks(self):
        source = TERMINAL_PAGE.read_text(encoding="utf-8")

        self.assertIn('command === "set_stream_buffer"', source)
        self.assertIn('"stream_buffer_updated"', source)
        self.assertIn('"storage_status"', source)
        self.assertIn("changelog_url: state.changelog_url ?? \"\"", source)

    def test_power_set_state_is_allowed_and_compiles_from_terminal(self):
        payload = validate_device_command_payload({"command": "power_set_state", "state": "soft_off_auto", "request_id": "req-power"})
        compiled = compile_terminal_command("power-set-state --state normal")

        self.assertEqual(payload["command"], "power_set_state")
        self.assertEqual(payload["state"], "soft_off_auto")
        self.assertEqual(compiled["payload"]["command"], "power_set_state")
        self.assertEqual(compiled["payload"]["state"], "normal")

    def test_set_indicators_compiles_external_led_color_and_oled_modes(self):
        compiled = compile_terminal_command(
            "set-indicators --external-led-mode enabled --preset solid_marker --external-led-color teal --brightness 0.35 "
            "--oled-mode auto --oled-page live_status --oled-update-hz 1 --oled-contrast 128"
        )
        payload = validate_device_command_payload(compiled["payload"])

        self.assertEqual(payload["command"], "set_indicators")
        self.assertEqual(payload["external_led"]["mode"], "enabled")
        self.assertEqual(payload["external_led"]["preset"], "solid_marker")
        self.assertEqual(payload["external_led"]["color"], "teal")
        self.assertEqual(payload["oled"]["mode"], "auto")
        self.assertEqual(payload["oled"]["page"], "live_status")

        system_status = compile_terminal_command("set-indicators --external-led-mode enabled --preset system_status")
        system_status_payload = validate_device_command_payload(system_status["payload"])
        self.assertEqual(system_status_payload["external_led"]["preset"], "system_status")

    def test_set_indicators_terminal_help_and_prompt_call_out_decimal_brightness(self):
        item = next(entry for entry in terminal_help_items() if entry["command"] == "set-indicators")
        source = TERMINAL_COMMANDS.read_text(encoding="utf-8")

        self.assertIn("0.10", item["description"])
        self.assertIn("--preset solid_marker", item["example"])
        self.assertIn("--external-led-color teal", item["example"])
        self.assertIn("--brightness 0.35", item["example"])
        self.assertIn('placeholder: "0.10, 0.20, 0.35, 0.50, 1.00"', source)

    def test_terminal_page_uses_v011_external_led_presets_and_color_picker(self):
        source = TERMINAL_COMMANDS.read_text(encoding="utf-8")

        self.assertIn('key: "external-led-color"', source)
        self.assertIn('labelKey: "externalLedColor"', source)
        for label_key in (
            "indicatorPreset_system_status",
            "indicatorPreset_connectivity",
            "indicatorPreset_pressure_meter",
            "indicatorPreset_stream_heartbeat",
            "indicatorPreset_calibration_auto",
            "indicatorPreset_solid_marker",
            "indicatorPreset_identify",
            "indicatorPreset_off",
            "indicatorColor_teal",
            "indicatorColor_green",
            "indicatorColor_blue",
            "indicatorColor_purple",
            "indicatorColor_amber",
            "indicatorColor_red",
            "indicatorColor_white",
        ):
            with self.subTest(label_key=label_key):
                self.assertIn(label_key, source)
        self.assertNotIn("indicatorPreset_stream_health", source)
        self.assertNotIn("indicatorPreset_pressure_activity", source)
        self.assertNotIn("indicatorPreset_recording_focus", source)
        self.assertNotIn("indicatorPreset_calibration_focus", source)

    def test_terminal_uses_board_capability_profile_for_gcu_overview_and_command_availability(self):
        source = TERMINAL_PAGE.read_text(encoding="utf-8")
        helper = BOARD_PROFILE.read_text(encoding="utf-8")

        self.assertIn("commandUnavailableReason", source)
        self.assertIn("selectedDeviceProfile.overviewAsset", source)
        self.assertIn("selectedDeviceProfile.digitalPinOrder", source)
        self.assertIn("selectedDeviceProfile.analogPinOrder", source)
        self.assertIn("supportsExternalLed", helper)
        self.assertIn("supportsOled", helper)
        self.assertIn("supportsIoVisualizerArtwork", helper)
        self.assertIn("VDCTLV23DGCULTSOVERVIEW.png", helper)

    def test_terminal_uses_arduino_file_read_write_commands(self):
        read_begin = compile_terminal_command("file-read-begin --scope logs --path device.log")
        read_chunk = compile_terminal_command("file-read-chunk --scope logs --path device.log --offset 0 --length 128")
        write_begin = compile_terminal_command("file-write-begin --scope user --path configs/profile.json --size 2 --sha256 deadbeef")
        write_chunk = compile_terminal_command("file-write-chunk --scope user --path configs/profile.json --offset 0 --data 4e48")
        write_finish = compile_terminal_command("file-write-finish --scope user --path configs/profile.json")

        self.assertEqual(read_begin["payload"]["command"], "file_read_begin")
        self.assertEqual(read_chunk["payload"]["command"], "file_read_chunk")
        self.assertEqual(write_begin["payload"]["command"], "file_write_begin")
        self.assertEqual(write_chunk["payload"]["command"], "file_write_chunk")
        self.assertEqual(write_finish["payload"]["command"], "file_write_finish")

        for command in ("file_upload_begin", "file_upload_chunk", "file_upload_finish", "file_download_begin", "file_download_chunk"):
            with self.subTest(command=command):
                with self.assertRaisesRegex(ValueError, "unknown_command"):
                    validate_device_command_payload({"command": command, "request_id": "req-old-file"})


if __name__ == "__main__":
    unittest.main()
