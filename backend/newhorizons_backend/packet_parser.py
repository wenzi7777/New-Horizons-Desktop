from __future__ import annotations

import struct
from typing import Any

from .wire import (
    APP_EVENT_FLAG_VALUE,
    BATTERY_BYTES_V5,
    CELL_STATUS_FLAG_FRAME_INVALID,
    EXT_APP_EVENT,
    EXT_CELL_STATUS,
    EXT_RANGE,
    EXT_RANGE_CELLS,
    FLAG_BATTERY,
    FLAG_EPOCH_VALID,
    FLAG_EXTENSIONS,
    FLAG_HEARTBEAT,
    FLAG_HMAC,
    FLAG_IMU,
    FLAG_MAG,
    FLAG_RAW_ADC as FLAG_RAWADC,
    IMU_BYTES,
    MAG_BYTES,
    PACKET_MAGIC as MAGIC,
    PACKET_VERSION_V5 as ARDUINO_PACKET_VERSION_V5,
    RANGE_CELLS_MAX_LEVELS,
    RANGE_DECISION_MASK,
    RANGE_DECISION_SHIFT,
    RANGE_FLAG_AUTO,
    RANGE_FLAG_HDR,
    RANGE_TLV_LEN,
    RANGE_UNIT_MV,
    RANGE_UNIT_US,
)

HEADER_LEN = 20
HEADER_PREFIX_STRUCT = struct.Struct("<HBB")
HEADER_TAIL_STRUCT = struct.Struct("<IIH")
HEADER_LEN_V4 = 24
HEADER_TAIL_STRUCT_V4 = struct.Struct("<IQH")
PACKET_VERSION = 2
ARDUINO_PACKET_VERSION = 3
ARDUINO_PACKET_VERSION_V4 = 4
BATTERY_BYTES = 4
# The v5 constants above come from wire.py, generated from the firmware's
# spec/wire.json; the older versions here are frozen history.


class PacketParseError(ValueError):
    pass


def infer_sensor_count(flags: int, payload_len: int, *, version: int = ARDUINO_PACKET_VERSION) -> int:
    matrix_bytes = payload_len
    if flags & FLAG_IMU:
        matrix_bytes -= IMU_BYTES
    if flags & FLAG_MAG:
        matrix_bytes -= MAG_BYTES
    if flags & FLAG_BATTERY:
        matrix_bytes -= BATTERY_BYTES_V5 if version == ARDUINO_PACKET_VERSION_V5 else BATTERY_BYTES
    # When raw ADC streaming is on, the matrix region carries two parallel
    # float arrays per sensor: the calibrated level and the raw reading.
    bytes_per_sensor = 8 if flags & FLAG_RAWADC else 4
    if matrix_bytes < 0 or matrix_bytes % bytes_per_sensor != 0:
        raise PacketParseError("invalid_payload_layout")
    return matrix_bytes // bytes_per_sensor


def _parse_extensions(payload: bytes) -> list[dict[str, Any]]:
    extensions: list[dict[str, Any]] = []
    offset = 0
    while offset < len(payload):
        if len(payload) - offset < 2:
            raise PacketParseError("invalid_extension_layout")
        extension_type = payload[offset]
        extension_len = payload[offset + 1]
        offset += 2
        end = offset + extension_len
        if end > len(payload):
            raise PacketParseError("invalid_extension_layout")
        extensions.append({"type": int(extension_type), "value": payload[offset:end]})
        offset = end
    return extensions


APP_EVENT_FIXED = struct.Struct("<IIIB")  # seq, frame_seq, uptime_ms, flags


def decode_app_event(value: bytes) -> dict[str, Any] | None:
    """An app_event TLV value (spec/PROTOCOL.md 3.1) in the shape the
    `app_events` command reports, or None when it is not one exactly."""
    if len(value) < APP_EVENT_FIXED.size:
        return None
    seq, frame_seq, uptime_ms, event_flags = APP_EVENT_FIXED.unpack_from(value, 0)
    offset = APP_EVENT_FIXED.size
    number: float | None = None
    if event_flags & APP_EVENT_FLAG_VALUE:
        if len(value) < offset + 4:
            return None
        # app_events prints the value with three decimals; match it.
        number = round(struct.unpack_from("<f", value, offset)[0], 3)
        offset += 4
    texts = []
    for _ in range(3):
        if offset >= len(value):
            return None
        length = value[offset]
        offset += 1
        if offset + length > len(value):
            return None
        try:
            texts.append(value[offset:offset + length].decode("utf-8"))
        except UnicodeDecodeError:
            return None
        offset += length
    if offset != len(value):
        return None
    event: dict[str, Any] = {
        "seq": int(seq),
        "frame_seq": int(frame_seq),
        "ms": int(uptime_ms),
        "app": texts[0],
        "event": texts[1],
        "detail": texts[2],
    }
    if number is not None:
        event["value"] = number
    return event


RANGE_STRUCT = struct.Struct("<BBHI")  # unit, flags, vref_mv, saturated_rows
RANGE_UNITS = {RANGE_UNIT_MV: "mV", RANGE_UNIT_US: "uS"}


def decode_range(value: bytes) -> dict[str, Any] | None:
    """The range TLV (TIA-CTL v2.0.F, spec/PROTOCOL.md 3.1): the unit, the Vref
    and the clipped rows of this frame, or None when it is not one exactly."""
    if len(value) != RANGE_TLV_LEN:
        return None
    unit, flags, vref_mv, saturated_rows = RANGE_STRUCT.unpack(value)
    if unit not in RANGE_UNITS:
        return None
    return {
        "unit": RANGE_UNITS[unit],
        "auto": bool(flags & RANGE_FLAG_AUTO),
        "vref_mv": int(vref_mv),
        "saturated_rows": int(saturated_rows),
        # Auto range v2: heavy cells re-read in this frame (range_cells says
        # which), and the move after this frame (0 hold, 1 clip drop, 2 early
        # drop, 3 raise).
        "hdr": bool(flags & RANGE_FLAG_HDR),
        "decision": int((flags & RANGE_DECISION_MASK) >> RANGE_DECISION_SHIFT),
    }


def decode_range_cells(value: bytes, cell_count: int) -> dict[str, Any] | None:
    """The range_cells TLV (auto range v2, spec/PROTOCOL.md 3.1): the re-read
    levels' Vrefs and a 2-bit code per cell (0 frame Vref, 1/2 re-read at that
    level, 3 out of range), or None when it is not one exactly for
    `cell_count` cells."""
    if len(value) < 1 or cell_count < 0:
        return None
    levels = value[0]
    if levels < 1 or levels > RANGE_CELLS_MAX_LEVELS:
        return None
    code_bytes = (cell_count + 3) // 4
    if len(value) != 1 + 2 * levels + code_bytes:
        return None
    levels_mv = [int(struct.unpack_from("<H", value, 1 + 2 * index)[0]) for index in range(levels)]
    packed = value[1 + 2 * levels:]
    codes = [(packed[index // 4] >> (2 * (index % 4))) & 3 for index in range(cell_count)]
    return {"levels_mv": levels_mv, "codes": codes}


def decode_cell_status(value: bytes, cell_count: int) -> dict[str, Any] | None:
    """The cell_status TLV (adaptive readout, firmware v2.12, spec/PROTOCOL.md
    3.1): whether the whole frame is invalid, and a 2-bit status per cell
    (0 ok, 1 under, 2 over, 3 invalid: an invalid cell's value is no
    measurement), or None when it is not one exactly for `cell_count` cells.
    A frame without it has every cell ok."""
    if len(value) < 1 or cell_count < 0:
        return None
    if len(value) != 1 + (cell_count + 3) // 4:
        return None
    packed = value[1:]
    codes = [(packed[index // 4] >> (2 * (index % 4))) & 3 for index in range(cell_count)]
    return {"frame_invalid": bool(value[0] & CELL_STATUS_FLAG_FRAME_INVALID), "codes": codes}


def _extension_is_known(item: dict[str, Any], cell_count: int) -> bool:
    if item["type"] == EXT_APP_EVENT:
        return decode_app_event(item["value"]) is not None
    if item["type"] == EXT_RANGE:
        return decode_range(item["value"]) is not None
    if item["type"] == EXT_RANGE_CELLS:
        return decode_range_cells(item["value"], cell_count) is not None
    if item["type"] == EXT_CELL_STATUS:
        return decode_cell_status(item["value"], cell_count) is not None
    return False


def _extensions_are_known(extensions: list[dict[str, Any]], cell_count: int) -> bool:
    return bool(extensions) and all(_extension_is_known(item, cell_count) for item in extensions)


def _v5_fixed_trailer_len(flags: int) -> int:
    return (IMU_BYTES if flags & FLAG_IMU else 0) + (MAG_BYTES if flags & FLAG_MAG else 0) + (BATTERY_BYTES_V5 if flags & FLAG_BATTERY else 0)


def _infer_sensor_count_with_extensions(flags: int, payload: bytes) -> int:
    """Without the device's matrix shape the extensions' start is unknown: try
    each sensor count and keep the one whose tail is exactly well-formed TLVs
    of known types. Only one fits in practice; more than one is refused."""
    per_sensor = 8 if flags & FLAG_RAWADC else 4
    fixed = _v5_fixed_trailer_len(flags)
    candidates = []
    for count in range(max(0, (len(payload) - fixed) // per_sensor), -1, -1):
        tail = payload[count * per_sensor + fixed:]
        if not tail:
            continue
        try:
            extensions = _parse_extensions(tail)
        except PacketParseError:
            continue
        if _extensions_are_known(extensions, count):
            candidates.append(count)
            if len(candidates) > 1:
                raise PacketParseError("sensor_count_ambiguous")
    if not candidates:
        raise PacketParseError("sensor_count_required_for_extensions")
    return candidates[0]


def _sensor_count_fits(flags: int, payload: bytes, sensor_count: int) -> bool:
    """Whether a packet with extensions reads cleanly at this sensor count:
    nothing after the fixed fields, or only known TLVs."""
    base_len = (sensor_count * (8 if flags & FLAG_RAWADC else 4)) + _v5_fixed_trailer_len(flags)
    if base_len > len(payload):
        return False
    try:
        extensions = _parse_extensions(payload[base_len:])
    except PacketParseError:
        return False
    return not extensions or _extensions_are_known(extensions, sensor_count)


def _split_v5_extensions(flags: int, payload: bytes, sensor_count: int | None) -> tuple[bytes, list[dict[str, Any]], int | None]:
    """The fixed part, the extensions, and the sensor count they were split at."""
    if not flags & FLAG_EXTENSIONS:
        return payload, [], sensor_count
    if sensor_count is None:
        sensor_count = _infer_sensor_count_with_extensions(flags, payload)
    elif not _sensor_count_fits(flags, payload, sensor_count):
        # The caller's count is what the device last reported; its matrix may
        # have been changed since, behind the caller's back. The packet itself
        # decides when it can (not with a TLV type newer than this parser).
        try:
            sensor_count = _infer_sensor_count_with_extensions(flags, payload)
        except PacketParseError:
            pass
    base_len = (sensor_count * (8 if flags & FLAG_RAWADC else 4)) + _v5_fixed_trailer_len(flags)
    if base_len > len(payload):
        raise PacketParseError("sensor_count_out_of_range")
    return payload[:base_len], _parse_extensions(payload[base_len:]), sensor_count


def parse_binary_packet(payload: bytes, sensor_count: int | None = None, device_uid: str | None = None) -> dict[str, Any]:
    if len(payload) < HEADER_LEN:
        raise PacketParseError("packet_too_short")

    magic, version, flags = HEADER_PREFIX_STRUCT.unpack_from(payload, 0)
    if magic != MAGIC:
        raise PacketParseError("invalid_magic")
    if version not in {PACKET_VERSION, ARDUINO_PACKET_VERSION, ARDUINO_PACKET_VERSION_V4, ARDUINO_PACKET_VERSION_V5}:
        raise PacketParseError("unsupported_version")
    packet_device_uid = payload[4:10].hex().upper()
    if len(packet_device_uid) != 12:
        raise PacketParseError("invalid_device_uid")

    epoch_ms: int | None = None
    if version in {ARDUINO_PACKET_VERSION_V4, ARDUINO_PACKET_VERSION_V5}:
        if len(payload) < HEADER_LEN_V4:
            raise PacketParseError("packet_too_short")
        header_len = HEADER_LEN_V4
        frame_id, raw_timestamp, payload_len = HEADER_TAIL_STRUCT_V4.unpack_from(payload, 10)
        if flags & FLAG_EPOCH_VALID:
            epoch_ms = int(raw_timestamp)
        timestamp_ms = raw_timestamp
    else:
        header_len = HEADER_LEN
        frame_id, timestamp_ms, payload_len = HEADER_TAIL_STRUCT.unpack_from(payload, 10)

    expected_len = header_len + payload_len
    if len(payload) < expected_len:
        raise PacketParseError("truncated_payload")

    base_payload, extensions = payload[header_len:expected_len], []
    if version == ARDUINO_PACKET_VERSION_V5:
        base_payload, extensions, sensor_count = _split_v5_extensions(flags, base_payload, sensor_count)
    base_payload_len = len(base_payload)
    if sensor_count is None:
        sensor_count = infer_sensor_count(flags, base_payload_len, version=version)

    matrix_end = header_len + (sensor_count * 4)
    base_expected_len = header_len + base_payload_len
    if matrix_end > base_expected_len:
        raise PacketParseError("sensor_count_out_of_range")

    matrix = _round_list(struct.unpack("<" + ("f" * sensor_count), payload[header_len:matrix_end])) if sensor_count else []
    offset = matrix_end

    raw_adc = None
    if flags & FLAG_RAWADC:
        raw_end = offset + (sensor_count * 4)
        if raw_end > base_expected_len:
            raise PacketParseError("sensor_count_out_of_range")
        raw_adc = _round_list(struct.unpack("<" + ("f" * sensor_count), payload[offset:raw_end])) if sensor_count else []
        offset = raw_end

    imu_payload = None
    acc = None
    gyro = None
    if flags & FLAG_IMU:
        if offset + IMU_BYTES > base_expected_len:
            raise PacketParseError("invalid_payload_layout")
        imu_values = list(struct.unpack("<7f", payload[offset:offset + IMU_BYTES]))
        offset += IMU_BYTES
        acc = _round_list(imu_values[0:3])
        gyro = _round_list(imu_values[3:6])
        imu_payload = {
            "acc": acc,
            "gyro": gyro,
            "temperature_c": round(float(imu_values[6]), 6),
        }

    mag = None
    if flags & FLAG_MAG:
        if offset + MAG_BYTES > base_expected_len:
            raise PacketParseError("invalid_payload_layout")
        mag = _round_list(struct.unpack("<3f", payload[offset:offset + MAG_BYTES]))
        offset += MAG_BYTES
        if imu_payload is None:
            imu_payload = {}
        imu_payload["mag"] = mag

    battery_payload = None
    if flags & FLAG_BATTERY:
        battery_bytes = BATTERY_BYTES_V5 if version == ARDUINO_PACKET_VERSION_V5 else BATTERY_BYTES
        if offset + battery_bytes > base_expected_len:
            raise PacketParseError("invalid_payload_layout")
        if version == ARDUINO_PACKET_VERSION_V5:
            status, fault, vbat_mv, soc_centi_percent = struct.unpack("<BBHH", payload[offset:offset + battery_bytes])
        else:
            status, fault, vbat_mv = struct.unpack("<BBH", payload[offset:offset + battery_bytes])
        offset += battery_bytes
        battery_payload = {
            "status": int(status),
            "fault": int(fault),
            "vbat_mv": int(vbat_mv),
        }
        if version == ARDUINO_PACKET_VERSION_V5:
            battery_payload["soc_centi_percent"] = int(soc_centi_percent)
            battery_payload["soc_percent"] = float(soc_centi_percent) / 100.0

    if offset != base_expected_len:
        raise PacketParseError("invalid_payload_layout")

    dn = device_uid or packet_device_uid
    result = {
        "protocol": "NHO/Arduino/1" if version in (ARDUINO_PACKET_VERSION, ARDUINO_PACKET_VERSION_V4, ARDUINO_PACKET_VERSION_V5) else "NewHorizons/Binary/2",
        "dn": dn,
        "device_uid": dn,
        "device_id": dn,
        "packet_device_uid": packet_device_uid,
        "packet_version": int(version),
        "frame_id": int(frame_id),
        "timestamp_ms": int(timestamp_ms),
        "ts": float(timestamp_ms) / 1000.0,
        "sn": int(sensor_count),
        "p": matrix,
        "raw_adc": raw_adc,
        "acc": acc,
        "gyro": gyro,
        "mag": mag,
        "imu": imu_payload,
        "battery": battery_payload,
        # Hex, not bytes: this dict is the visualization payload, sent to the
        # browser as JSON -- bytes there failed json.dumps and closed the
        # browser's WebSocket whenever a packet carried an app event.
        "extensions": [{"type": item["type"], "hex": item["value"].hex()} for item in extensions],
        "app_events": [
            event for event in (decode_app_event(item["value"]) for item in extensions if item["type"] == EXT_APP_EVENT)
            if event is not None
        ],
        # How the levels were read (v2.0.F): None = ADC mV, as every other board.
        "range": next(
            (decoded for decoded in (decode_range(item["value"]) for item in extensions if item["type"] == EXT_RANGE)
             if decoded is not None),
            None,
        ),
        # Auto range v2: which cells were re-read / out of range (only in
        # frames where some were); None otherwise.
        "range_cells": next(
            (decoded for decoded in (
                decode_range_cells(item["value"], int(sensor_count)) for item in extensions if item["type"] == EXT_RANGE_CELLS
            ) if decoded is not None),
            None,
        ),
        # Adaptive readout: each cell's status (only in frames where one is
        # not ok); None = every cell ok.
        "cell_status": next(
            (decoded for decoded in (
                decode_cell_status(item["value"], int(sensor_count)) for item in extensions if item["type"] == EXT_CELL_STATUS
            ) if decoded is not None),
            None,
        ),
        "flags": int(flags),
    }
    if epoch_ms is not None:
        result["device_epoch_ms"] = epoch_ms
    return result


def _round_list(values: Any) -> list[float]:
    return [round(float(value), 6) for value in values]
