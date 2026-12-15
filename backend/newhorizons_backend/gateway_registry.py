"""The relays: Gateways and Hubs that connect over the upstream WebSocket
(gateway_ws.py). Their registration and summaries, which devices each one
carries and how a device's presence follows them, the claim handshake,
LAN migration, and the gateway_command channel that
manages a Hub itself.

A mixin of NewHorizonsService (service.py): it shares the service's lock and
state and has no __init__ of its own.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any, Callable
import os
import time
import uuid

from .result_chunks import normalize_device_result
from .service_constants import GATEWAY_CONTROL_UNAVAILABLE

# What can register as a relay. "gateway" is the Python NH Gateway (legacy
# now: NH Studio replaces it), "hub" the ESP-NOW Hub, "studio" / "pocket"
# the NH Studio desktop app and the NH Pocket Android app, "relay" NH Studio
# headless (nh-studio: relay only, no sign-in, like the Hub). A hello
# without client_type is an old Gateway's.
RELAY_CLIENT_TYPES = ("gateway", "hub", "studio", "pocket", "relay")
RELAY_DEFAULT_NAMES = {
    "gateway": "NH Gateway",
    "hub": "NH Hub",
    "studio": "NH Studio",
    "pocket": "NH Pocket",
    "relay": "NH Studio headless",
}


# A relay that has been offline this long is dropped from the list. Relay
# ids are made per install (NH Studio / Pocket / Hub), so a reinstall, a
# factory reset or a dev run leaves its old id behind for good otherwise.
# NEWHORIZONS_RELAY_OFFLINE_TTL_DAYS=0 keeps them forever.
DEFAULT_RELAY_OFFLINE_TTL_DAYS = 7.0


def relay_offline_ttl() -> timedelta | None:
    raw = os.getenv("NEWHORIZONS_RELAY_OFFLINE_TTL_DAYS", "")
    try:
        days = float(raw) if raw.strip() else DEFAULT_RELAY_OFFLINE_TTL_DAYS
    except ValueError:
        days = DEFAULT_RELAY_OFFLINE_TTL_DAYS
    return timedelta(days=days) if days > 0 else None


# An app relay (NH Studio / Pocket / headless) that never signed in goes
# sooner: every fresh install or dev run mints a new id, and one nobody signed
# in with is rarely worth keeping. NEWHORIZONS_UNAUTH_RELAY_OFFLINE_TTL_DAYS=0
# gives them the normal TTL. Hubs and legacy Gateways always get the normal one.
DEFAULT_UNAUTH_RELAY_OFFLINE_TTL_DAYS = 1.0
APP_RELAY_CLIENT_TYPES = ("studio", "pocket", "relay")


def relay_unauthenticated_offline_ttl() -> timedelta | None:
    raw = os.getenv("NEWHORIZONS_UNAUTH_RELAY_OFFLINE_TTL_DAYS", "")
    try:
        days = float(raw) if raw.strip() else DEFAULT_UNAUTH_RELAY_OFFLINE_TTL_DAYS
    except ValueError:
        days = DEFAULT_UNAUTH_RELAY_OFFLINE_TTL_DAYS
    return timedelta(days=days) if days > 0 else None


def normalize_relay_client_type(value: Any) -> str:
    client_type = str(value or "").strip().lower()
    return client_type if client_type in RELAY_CLIENT_TYPES else "gateway"


def _offline_sender(_payload: dict[str, Any]) -> None:
    """The sender of a relay entry no session backs (see record_gateway_summary)."""


def _channel_or(value: Any, fallback: Any) -> int:
    # A reported channel (1-14) wins; missing or invalid keeps the fallback.
    try:
        channel = int(value)
    except (TypeError, ValueError):
        channel = 0
    if channel > 0:
        return channel
    try:
        return max(0, int(fallback or 0))
    except (TypeError, ValueError):
        return 0


class GatewayRegistryMixin:
    def list_hub_lan_devices(self, gateway_id: str) -> list[dict[str, Any]]:
        # Real-hardware finding (see the plan's Step 5b section): a Hub
        # trying to discover nearby devices via its own local UDP
        # findme_probe broadcast got nothing back on a network with client
        # isolation between WiFi STA clients -- but every device already
        # reports its presence to this Backend via its own (device-
        # initiated, unaffected by that isolation) attach flow. So instead
        # of the Hub scanning the LAN itself, it asks the Backend for the
        # same device list `/api/devices` already exposes, filtered to
        # devices not already on this Hub's own gateway_id.
        gateway_id = str(gateway_id or "").strip()
        with self._lock:
            items = [self._decorate_device_entry(self._devices[key]) for key in sorted(self._devices.keys())]
        result: list[dict[str, Any]] = []
        for item in items:
            device_uid = str(item.get("device_uid") or "").strip()
            if not device_uid:
                continue
            # "Already on this Hub" only counts while the device is
            # actually routed through it (transport_path=="gateway_wss").
            # gateway_id alone isn't enough to exclude on: it's left over
            # from the last gateway_wss attach and doesn't get cleared
            # when a device later switches to a direct transport (arduino_udp/
            # udp) -- found on real hardware testing "取消" then rescanning,
            # which would otherwise wrongly hide the very device the scan
            # is supposed to surface.
            if (
                gateway_id
                and str(item.get("gateway_id") or "") == gateway_id
                and str(item.get("transport_path") or "") == "gateway_wss"
            ):
                continue
            result.append({
                "device_uid": device_uid,
                "device_name": str(item.get("display_name") or item.get("device_name") or ""),
                "transport_path": str(item.get("transport_path") or ""),
                "gateway_id": str(item.get("gateway_id") or ""),
                "mode": str(item.get("mode") or ""),
            })
        return result

    def migrate_device_to_hub(self, device_uid: str, hub_mac: str) -> dict[str, Any]:
        # Counterpart to list_hub_lan_devices(): relays the migration
        # commands through this Backend's already-working command-dispatch
        # path (publish_command(), the same one the REST device-command
        # API uses) instead of having the Hub send them directly to the
        # device over WiFi/UDP -- that direction is the one found blocked
        # on real hardware.
        device_uid = self._resolve_known_device_uid(device_uid)
        hub_mac = str(hub_mac or "").strip()
        if not hub_mac:
            raise ValueError("hub_mac_required")
        self.publish_command(device_uid, {
            "command": "set_transport",
            "request_id": uuid.uuid4().hex,
            "mode": "espnow",
            "hub_mac": hub_mac,
        })
        # Give the device a moment to apply + persist the transport change
        # before telling it to reboot into it -- mirrors the same
        # set_transport-then-delay-then-reboot sequencing the Hub's own
        # (now-removed) direct UDP migration code used.
        time.sleep(0.2)
        self.publish_command(device_uid, {
            "command": "reboot",
            "request_id": uuid.uuid4().hex,
        })
        return {"status": "queued", "device_uid": device_uid}

    def publish_gateway_command(self, gateway_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        # Counterpart to publish_command() above, but targets a Hub/Gateway
        # process itself rather than a downstream device_uid -- much
        # simpler since there's exactly one transport (the Hub/Gateway's
        # own WS session, already tracked in _gateway_session_senders for
        # gateway_claim_update/etc.) and no per-mode command gating.
        # Hubs and Gateways each have their own command set; a Gateway only
        # takes commands once its hello says it can ("gateway_command" in
        # capabilities, Gateway v1.0.0+) -- an older one would drop them.
        gateway_id = str(gateway_id or "").strip()
        if not gateway_id:
            raise ValueError("gateway_id_required")
        command = str(payload.get("command") or "")
        request_id = str(payload.get("request_id") or uuid.uuid4().hex)
        payload = dict(payload)
        payload["request_id"] = request_id
        with self._lock:
            entry = self._gateways.get(gateway_id)
            if entry is None:
                allowed = self.HUB_COMMANDS | self.GATEWAY_COMMANDS
            elif entry.get("client_type") == "hub":
                allowed = self.HUB_COMMANDS
            else:
                allowed = self.GATEWAY_COMMANDS
            if command not in allowed:
                raise ValueError("unknown_command")
            sender = self._gateway_session_senders.get(gateway_id)
            if sender is None:
                raise RuntimeError(GATEWAY_CONTROL_UNAVAILABLE)
            if (
                entry is not None
                and entry.get("client_type") != "hub"
                and "gateway_command" not in (entry.get("capabilities") or [])
            ):
                raise ValueError("unsupported_by_relay")
            message = {
                "type": "gateway_command",
                "request_id": request_id,
                "payload": payload,
            }
            try:
                sender(message)
            except Exception:
                self._gateway_session_senders.pop(gateway_id, None)
                raise RuntimeError(GATEWAY_CONTROL_UNAVAILABLE)
        return {
            "status": "queued",
            "transport": "gateway_wss",
            "gateway_id": gateway_id,
            "payload": payload,
            "request_id": request_id,
        }

    def record_gateway_command_result(self, gateway_id: str, payload: dict[str, Any]) -> None:
        # Inbound gateway_command_result -- much simpler than
        # _record_result() below since there's no device entry to merge
        # into, just a broadcast so the Desktop UI waiting on this
        # request_id can resolve it. ws.py's generic event listener
        # forwards any _emit_event() call to every connected browser
        # verbatim, so no new subscription plumbing is needed here.
        if not isinstance(payload, dict):
            return
        request_id = str(payload.get("request_id") or "")
        self._emit_event(
            {
                "type": "gateway_command_result",
                "gateway_id": str(gateway_id or ""),
                "request_id": request_id,
                "result": payload.get("result") if isinstance(payload.get("result"), dict) else {},
            }
        )

    def register_gateway(self, gateway_id: str, sender: Callable[[dict[str, Any]], None], payload: dict[str, Any] | None = None) -> str:
        gateway_id = str(gateway_id or "").strip() or "gateway-{}".format(id(sender))
        payload = dict(payload or {})
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            self._gateway_session_senders[gateway_id] = sender
            existing = dict(self._gateways.get(gateway_id, {}))
            # Sticky -- only the initial `hello` carries this (see
            # HubUplinkClient.cpp's hello construction); a real Gateway's
            # hello never sends it, so absence defaults to "gateway" for
            # backward compatibility. Previously there was no wire-level
            # self-identification at all, so every entry (Hub included)
            # silently defaulted to the Gateway name below.
            client_type = normalize_relay_client_type(payload.get("client_type") or existing.get("client_type"))
            default_name = RELAY_DEFAULT_NAMES[client_type]
            # Set by gateway_ws.py from the app token the relay connected
            # with (NH Studio / Pocket); sticky like client_type.
            app_id = str(payload.get("app_id") if "app_id" in payload else existing.get("app_id", "") or "")
            authenticated = bool(payload.get("authenticated") if "authenticated" in payload else existing.get("authenticated", False))
            # The Desktop account a signed-in app uses (set with authenticated, by gateway_ws.py).
            account = str(payload.get("account") or "") if "authenticated" in payload else str(existing.get("account") or "")
            # Sticky like client_type: hello carries it, later messages
            # (gateway_status, claim requests) usually don't.
            capabilities = payload.get("capabilities")
            if not isinstance(capabilities, list):
                capabilities = existing.get("capabilities") or []
            update_channel = str(payload.get("update_channel") or existing.get("update_channel") or "")
            # Gateway only: false when its owner turned off "accept remote
            # management" in its own WebUI. Sticky; absent (older Gateways,
            # Hubs) counts as allowed.
            remote_management = payload.get("remote_management")
            if not isinstance(remote_management, bool):
                remote_management = existing.get("remote_management", True)
            update = payload.get("update", existing.get("update"))
            if isinstance(update, dict) and update_channel and not update.get("channel"):
                # A Gateway names its channel at the top level; the UI reads
                # it from the update block, where a Hub reports it.
                update = {**update, "channel": update_channel}
            existing.update({
                "gateway_id": gateway_id,
                "gateway_name": payload.get("gateway_name") or payload.get("name") or existing.get("gateway_name") or default_name,
                "client_type": client_type,
                "app_id": app_id,
                "authenticated": authenticated,
                "account": account if authenticated else "",
                # The Python Gateway is superseded by NH Studio; the Relays
                # page shows it as legacy.
                "legacy": client_type == "gateway",
                "capabilities": [str(item) for item in capabilities],
                "update_channel": update_channel,
                "remote_management": bool(remote_management),
                "mac": payload.get("mac", existing.get("mac", "")),
                "ip": payload.get("ip", existing.get("ip", "")),
                "version": payload.get("version") or existing.get("version", ""),
                "enabled": bool(payload.get("enabled", existing.get("enabled", True))),
                "status": "online",
                "last_seen": now,
                "connected_at": payload.get("connected_at") or existing.get("connected_at") or now,
                "upstream_path": "gateway_wss",
                "target_mode": payload.get("target_mode", existing.get("target_mode", "")),
                "server_url": payload.get("server_url", existing.get("server_url", "")),
                "local_ports": payload.get("local_ports", existing.get("local_ports", {})),
                "upstream": payload.get("upstream", existing.get("upstream", {})),
                "serving_devices": sorted([uid for uid, gid in self._gateway_device_ids.items() if gid == gateway_id]),
                "serving_device_count": len([uid for uid, gid in self._gateway_device_ids.items() if gid == gateway_id]),
                "denied_devices": payload.get("denied_devices", existing.get("denied_devices", [])),
                "denied_count": len(payload.get("denied_devices", existing.get("denied_devices", [])) or []),
                "udp_forwarded": int(payload.get("udp_forwarded", existing.get("udp_forwarded", 0)) or 0),
                "udp_dropped": int(payload.get("udp_dropped", existing.get("udp_dropped", 0)) or 0),
                "last_error": payload.get("last_error", existing.get("last_error", "")),
                "claims": [dict(item) for item in self._gateway_claims.values() if item.get("gateway_id") == gateway_id],
                # Hub only: the Wi-Fi/ESP-NOW channel it is on (set by its
                # AP, not by us), from gateway_status. Hello carries none,
                # so keep the last one until the session goes offline.
                "channel": _channel_or(payload.get("channel"), existing.get("channel", 0)),
                "paired_devices": payload.get("paired_devices", existing.get("paired_devices", [])),
                # Hub only: its wall clock, which it serves to paired devices.
                "clock": payload.get("clock", existing.get("clock")),
                # Its update state: a Hub's OtaManager status, or a Gateway
                # v1.0.0+'s update block (same field names).
                "update": update,
                # Gateway only: devices it has heard FindMe from on its LAN.
                "nearby_devices": payload.get("nearby_devices", existing.get("nearby_devices", [])),
            })
            self._gateways[gateway_id] = existing
            event_item = dict(existing)
        self._emit_event({"type": "gateway_update", "item": event_item})
        return gateway_id

    def gateway_takeover_allowed(self, gateway_id: str, sender: Callable[[dict[str, Any]], None], hello: dict[str, Any]) -> bool:
        """Whether a session may register as `gateway_id`.

        A relay that reconnects before its old socket closed takes its own
        id over, as always. What is refused: a relay without an app token
        taking the id of a signed-in NH Studio / Pocket that is online
        through another socket."""
        gateway_id = str(gateway_id or "").strip()
        if not gateway_id:
            return True
        with self._lock:
            owner = self._gateway_session_senders.get(gateway_id)
            entry = self._gateways.get(gateway_id) or {}
            if owner is None or owner is sender or owner == sender or entry.get("status") != "online":
                return True
            return not bool(entry.get("authenticated")) or bool(hello.get("authenticated"))

    def record_gateway_summary(
        self,
        gateway_id: str,
        payload: dict[str, Any],
        sender: Callable[[dict[str, Any]], None] | None = None,
        identity: dict[str, Any] | None = None,
    ) -> None:
        payload = dict(payload or {})
        if sender is not None:
            with self._lock:
                owner = self._gateway_session_senders.get(gateway_id)
                registered = gateway_id in self._gateways
            if owner is not None and owner is not sender and owner != sender:
                # Another session holds this id: its status must not be
                # overwritten by a stale or foreign one.
                return
            if owner is None or not registered:
                # The entry was deleted (or its session dropped) while this
                # socket stayed open: put the relay back as itself, with its
                # real sender, so it goes offline when the socket closes
                # instead of staying "online" behind a do-nothing sender.
                self.register_gateway(gateway_id, sender, dict(identity or {}))
        now = datetime.now(timezone.utc).isoformat()
        state = payload.get("state") if isinstance(payload.get("state"), dict) else {}
        devices = state.get("devices") if isinstance(state.get("devices"), list) else []
        denied = state.get("denied_devices") if isinstance(state.get("denied_devices"), list) else []
        claims = state.get("claims") if isinstance(state.get("claims"), list) else []
        nearby = state.get("nearby_devices") if isinstance(state.get("nearby_devices"), list) else []
        local_ports = {
            "udp": payload.get("listen_udp_port"),
            "findme": payload.get("listen_discovery_port"),
        }
        forwarded = 0
        dropped = 0
        for device in devices:
            if not isinstance(device, dict):
                continue
            forwarded += int(device.get("udp_forwarded", 0) or 0)
            dropped += int(device.get("udp_dropped", 0) or 0)
        claim_events: list[dict[str, Any]] = []
        device_events: list[dict[str, Any]] = []
        with self._lock:
            sender = self._gateway_session_senders.get(gateway_id)
            for device in devices:
                if not isinstance(device, dict):
                    continue
                device_uid = self._resolve_known_device_uid(device.get("device_uid") or device.get("uid") or "")
                if not device_uid:
                    continue
                connected = bool(device.get("connected")) or str(device.get("findme_state") or "").lower() == "attached"
                if connected and sender is not None:
                    self._gateway_senders[device_uid] = sender
                    self._gateway_device_ids[device_uid] = gateway_id
                elif not connected and self._gateway_device_ids.get(device_uid) == gateway_id:
                    self._gateway_senders.pop(device_uid, None)
                    self._gateway_device_ids.pop(device_uid, None)
                event_item = self._record_gateway_device_presence_locked(device_uid, gateway_id, device, connected, now, allow_disconnect_grace=True)
                if event_item is not None:
                    device_events.append(event_item)
            for item in claims:
                if not isinstance(item, dict):
                    continue
                claim_id = str(item.get("claim_id") or "").strip()
                if not claim_id:
                    continue
                claim = dict(item)
                claim["gateway_id"] = gateway_id
                previous = self._gateway_claims.get(claim_id, {})
                self._gateway_claims[claim_id] = claim
                if previous.get("state") != claim.get("state") or previous.get("last_error") != claim.get("last_error"):
                    claim_events.append({"type": "gateway_claim_update", **claim})
        live_sender = self._gateway_session_senders.get(gateway_id)
        if live_sender is None:
            # No session (direct calls, tests): keep the entry without
            # recording a sender that would keep it "online" forever.
            live_sender = sender or _offline_sender
        self.register_gateway(
            gateway_id,
            live_sender,
            {
                "gateway_name": payload.get("gateway_name"),
                "version": payload.get("version", ""),
                "mac": payload.get("mac", ""),
                "ip": payload.get("ip", ""),
                "enabled": bool(payload.get("enabled", True)),
                "target_mode": payload.get("target_mode"),
                "server_url": payload.get("server_url"),
                "local_ports": local_ports,
                "upstream": payload.get("upstream", {}),
                "denied_devices": denied,
                "udp_forwarded": forwarded,
                "udp_dropped": dropped,
                "last_error": payload.get("last_error", ""),
                "paired_devices": payload.get("paired_devices", []),
                "clock": payload.get("clock"),
                "update": payload.get("update"),
                "update_channel": payload.get("update_channel"),
                "remote_management": payload.get("remote_management"),
                "nearby_devices": nearby,
                "channel": payload.get("channel"),
            },
        )
        for event_item in device_events:
            self._emit_event({"type": "device_update", "item": event_item})
        for event in claim_events:
            self._emit_event(event)

    def register_gateway_device(self, device_uid: str, sender: Callable[[dict[str, Any]], None], gateway_id: str = "") -> str:
        device_uid = self._resolve_known_device_uid(device_uid)
        if not device_uid:
            return ""
        with self._lock:
            self._gateway_senders[device_uid] = sender
            if gateway_id:
                self._gateway_device_ids[device_uid] = gateway_id
                device_event = self._record_gateway_device_presence_locked(
                    device_uid,
                    gateway_id,
                    {"device_uid": device_uid, "connected": True},
                    True,
                    datetime.now(timezone.utc).isoformat(),
                )
                if gateway_id in self._gateways:
                    gateway = dict(self._gateways[gateway_id])
                    gateway["serving_devices"] = sorted([uid for uid, gid in self._gateway_device_ids.items() if gid == gateway_id])
                    gateway["serving_device_count"] = len(gateway["serving_devices"])
                    self._gateways[gateway_id] = gateway
                    gateway_event = dict(gateway)
                else:
                    gateway_event = None
            else:
                gateway_event = None
                device_event = None
        if device_event is not None:
            self._emit_event({"type": "device_update", "item": device_event})
        if gateway_event is not None:
            self._emit_event({"type": "gateway_update", "item": gateway_event})
        return device_uid

    def register_gateway_reply(self, device_uid: str, sender: Callable[[dict[str, Any]], None], gateway_id: str) -> bool:
        """A command result relayed by `gateway_id`.

        The device answers whichever relay sent it a command, so a result
        proves the device is reachable through that relay, not that the relay
        serves it. When another relay currently serves the device, its
        heartbeats decide; registering the replier here made two Gateways on
        one LAN take turns owning the device (each status poll went through
        the last one to answer). Returns whether `gateway_id` is (now) the
        device's relay.
        """
        uid = self._resolve_known_device_uid(device_uid)
        if not uid:
            return False
        with self._lock:
            owner = self._gateway_device_ids.get(uid, "")
            if owner and gateway_id and owner != gateway_id and uid in self._gateway_senders:
                return False
        self.register_gateway_device(uid, sender, gateway_id=gateway_id)
        return True

    def _record_gateway_device_presence_locked(
        self,
        device_uid: str,
        gateway_id: str,
        device: dict[str, Any],
        connected: bool,
        seen_at: str,
        allow_disconnect_grace: bool = False,
    ) -> dict[str, Any] | None:
        existing = dict(self._devices.get(device_uid, {}))
        actually_connected = connected
        if not connected and allow_disconnect_grace and self._should_preserve_recent_findme_attachment(existing, seen_at):
            connected = True
            device = dict(device)
            existing_findme = existing.get("findme") if isinstance(existing.get("findme"), dict) else {}
            device["connected"] = True
            device["findme_state"] = "attached"
            device.setdefault("addr", existing_findme.get("device_addr", ""))
            device.setdefault("gateway_name", existing_findme.get("gateway_name", ""))
            device.setdefault("udp_port", existing_findme.get("udp_port", ""))
        device_name = str(device.get("device_name") or device.get("name") or existing.get("device_name") or device_uid)
        device_name = self._canonical_device_name(device_name, device_uid)
        gateway_state = {
            "gateway_id": gateway_id,
            "connected": bool(connected),
            "findme_state": str(device.get("findme_state") or ""),
            "updated_at": seen_at,
        }
        findme_state = {
            "state": str(device.get("findme_state") or ("attached" if connected else "disconnected")),
            "gateway_id": gateway_id,
            "gateway_name": device.get("gateway_name", ""),
            # Not "host" / "last_success_ms": the device's own status uses
            # those for the relay's address and its own uptime ms, and the two
            # writers took turns (the FindMe card flickered between the
            # device's IP and the relay's). The relay's view of the device
            # gets its own keys.
            "device_addr": device.get("last_findme_addr") or device.get("addr") or "",
            "udp_port": device.get("udp_port", ""),
            "claim_id": device.get("claim_id", ""),
            "last_findme_at": device.get("last_findme_at", ""),
            "last_heartbeat_at": device.get("last_heartbeat_at", ""),
            "last_error": device.get("findme_reason", ""),
        }
        boot_transition = None if connected else self._active_boot_transition_locked(device_uid)
        incoming = {
            "device_uid": device_uid,
            "device_name": device_name,
            "nickname": self._nicknames.get(device_uid, ""),
            "display_name": self._nicknames.get(device_uid, "") or device_name,
            "gateway_id": gateway_id,
            # Which kind of client is currently relaying this device --
            # "hub" (New Horizons Hub, ESP-NOW) or "gateway" (New Horizons
            # Gateway software). Resolved from the serving gateway_id's own
            # entry rather than anything the device itself reports, since a
            # device has no notion of what's relaying it.
            "client_type": self._gateways.get(gateway_id, {}).get("client_type", ""),
            "gateway_connected": bool(connected),
            "last_gateway_seen_at": seen_at,
            "gateway_state": gateway_state,
            # A Hub is not a FindMe gateway: its snapshot would say "attached"
            # while the device's own status says "idle", and the two writers
            # took turns (the FindMe card flickered every few seconds). The
            # Hub's view of the device lives in gateway_state instead.
            "findme": None
            if self._gateways.get(gateway_id, {}).get("client_type") == "hub"
            else {k: v for k, v in findme_state.items() if v not in (None, "")},
            "protocol": device.get("protocol"),
            "firmware_version": device.get("firmware_version"),
            "hardware_model": device.get("hardware_model"),
            "transport_path": device.get("transport_path"),
            # "usb" while the device is on this relay's USB cable (its Wi-Fi
            # off); "" otherwise, which also clears it once unplugged.
            "link": str(device.get("link") or ""),
            "last_heartbeat_at": device.get("last_heartbeat_at"),
            "recording_enabled": device_uid in self._recording_enabled,
            "recording_started_at_ms": self._recording_started_at_locked(device_uid),
            "recording_error": self._recording_errors.get(device_uid, ""),
        }
        runtime = device.get("runtime") if isinstance(device.get("runtime"), dict) else {}
        mode = device.get("mode") or runtime.get("mode")
        # A Gateway/Hub heartbeat only relays its own cached view of this
        # device's mode, on its own independent cadence -- it is never
        # fresher than the device's own direct status/result reports. If we
        # already have a recent-enough direct-sourced mode, keep it instead
        # of taking whatever this relayed snapshot says (regardless of
        # which of normal/maintenance/safe_maintenance/safemaintenance
        # either side is asserting) -- otherwise the two independently-
        # cadenced writers keep re-asserting their own value for the same
        # device and the merged mode (and the Desktop UI) flickers
        # continuously between them. See _has_fresh_direct_mode_locked().
        if mode and self._has_fresh_direct_mode_locked(existing, seen_at):
            mode = existing.get("mode")
        if boot_transition is not None:
            incoming["mode"] = "booting"
            incoming["booting"] = True
            incoming["boot_target_mode"] = boot_transition.get("target_mode", "")
            incoming["boot_command"] = boot_transition.get("command", "")
            incoming["boot_expires_at_monotonic"] = boot_transition.get("expires_at", 0)
            mode = "booting"
        if mode:
            incoming["mode"] = mode
        incoming["last_seen_at"] = seen_at
        # `last_live_seen_at` tracks when the device was *genuinely* online.
        # The findme disconnect grace may keep `gateway_connected` (and thus
        # connected) reported as True to ride out a transient snapshot, but
        # that grace must NOT advance the live-seen clock — otherwise the
        # gateway's repeated disconnected snapshots would keep last_live_seen_at
        # fresh forever, the grace would never expire, and a powered-off /
        # soft-off device would stay "online" with an ever-advancing "last seen".
        # So live-seen only advances on an actually-connected snapshot.
        if actually_connected:
            incoming["last_live_seen_at"] = seen_at
            incoming["last_kind"] = "gateway"
        elif existing and (
            not existing.get("gateway_id")
            or not gateway_id
            or existing.get("gateway_id") == gateway_id
        ):
            # A disconnected/stale report only updates the display if it
            # comes from the current owner (existing.gateway_id ==
            # gateway_id), if there's no recorded owner yet to protect
            # (existing.gateway_id empty -- e.g. a device only seen so far
            # via a direct result/findme path that never set gateway_id),
            # or if it's an explicit "no owner" clear (gateway_id=="", used
            # by delete_gateway()/unregister_gateway_sender() when the
            # owning gateway/hub itself just went away). What this blocks
            # is specifically a *different*, still-registered gateway/hub
            # overwriting a live owner's entry with its own stale view --
            # that used to also be let through whenever the display wasn't
            # already "disconnected", which let a stale, long-departed
            # gateway/hub keep re-flipping the display back to itself on
            # every heartbeat.
            incoming["last_kind"] = existing.get("last_kind") or "gateway"
        else:
            return None
        merged = self._merge_device_entry(existing, incoming)
        self._devices[device_uid] = merged
        return self._decorate_device_entry(merged)

    @classmethod
    def _should_preserve_recent_findme_attachment(cls, existing: dict[str, Any], seen_at: str) -> bool:
        findme = existing.get("findme") if isinstance(existing.get("findme"), dict) else {}
        if str(findme.get("state") or "").strip().lower() != "attached":
            return False
        # Measure how long ago the device was *genuinely online*, not how long
        # ago the gateway last mentioned it. `last_seen_at` is refreshed every
        # gateway snapshot even while the gateway reports the device as
        # disconnected (the gateway keeps mentioning the device for its own
        # 90s stale window), so using it would make this grace window never
        # expire — a powered-off / soft-off device would stay "online" forever.
        # `last_live_seen_at` is only refreshed while the device is connected,
        # so the grace correctly rides out a single transient disconnect
        # snapshot and then lets the device go offline.
        last_live = str(existing.get("last_live_seen_at") or existing.get("last_seen_at") or "")
        if not last_live:
            return False
        seen_dt = cls._parse_iso_datetime(seen_at)
        last_live_dt = cls._parse_iso_datetime(last_live)
        if seen_dt is None or last_live_dt is None:
            return False
        age = (seen_dt - last_live_dt).total_seconds()
        return 0 <= age <= cls.FINDME_DISCONNECT_GRACE_SEC

    @staticmethod
    def _parse_iso_datetime(value: str) -> datetime | None:
        text = str(value or "").strip()
        if not text:
            return None
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        try:
            parsed = datetime.fromisoformat(text)
        except ValueError:
            return None
        if parsed.tzinfo is None:
            return parsed.replace(tzinfo=timezone.utc)
        return parsed

    def unregister_gateway_sender(self, sender: Callable[[dict[str, Any]], None]) -> None:
        gateway_updates: list[dict[str, Any]] = []
        device_updates: list[dict[str, Any]] = []
        now = datetime.now(timezone.utc).isoformat()
        with self._lock:
            stale = [
                (device_uid, self._gateway_device_ids.get(device_uid, ""))
                for device_uid, existing in self._gateway_senders.items()
                if existing is sender or existing == sender
            ]
            for device_uid, gateway_id in stale:
                self._gateway_senders.pop(device_uid, None)
                self._gateway_device_ids.pop(device_uid, None)
                event_item = self._record_gateway_device_presence_locked(
                    device_uid,
                    gateway_id,
                    {"device_uid": device_uid, "connected": False},
                    False,
                    now,
                )
                if event_item is not None:
                    device_updates.append(event_item)
            stale_gateways = [gateway_id for gateway_id, existing in self._gateway_session_senders.items() if existing is sender or existing == sender]
            for gateway_id in stale_gateways:
                self._gateway_session_senders.pop(gateway_id, None)
                gateway = dict(self._gateways.get(gateway_id, {"gateway_id": gateway_id}))
                gateway["status"] = "offline"
                # An offline Hub is on no channel.
                gateway["channel"] = 0
                gateway["last_seen"] = now
                gateway["serving_devices"] = sorted([uid for uid, gid in self._gateway_device_ids.items() if gid == gateway_id])
                gateway["serving_device_count"] = len(gateway["serving_devices"])
                self._gateways[gateway_id] = gateway
                gateway_updates.append(dict(gateway))
        for device in device_updates:
            self._emit_event({"type": "device_update", "item": device})
        for gateway in gateway_updates:
            self._emit_event({"type": "gateway_update", "item": gateway})

    def prune_offline_gateways(self, older_than: timedelta | None = None) -> list[str]:
        """Drops relays offline for longer than `older_than` (default: the
        configured TTL; timedelta(0) drops every offline relay). Returns
        their ids; emits a fresh gateway_snapshot when any went."""
        ttl = relay_offline_ttl() if older_than is None else older_than
        if ttl is None:
            return []
        with self._lock:
            removed = self._prune_offline_gateways_locked(ttl)
            snapshot = [dict(self._gateways[key]) for key in sorted(self._gateways.keys())] if removed else []
        if removed:
            self._emit_event({"type": "gateway_snapshot", "items": snapshot})
        return removed

    def _prune_offline_gateways_locked(self, ttl: timedelta) -> list[str]:
        now = datetime.now(timezone.utc)
        cutoff = now - ttl
        unauth_ttl = relay_unauthenticated_offline_ttl()
        unauth_cutoff = now - min(ttl, unauth_ttl) if unauth_ttl is not None else cutoff
        removed: list[str] = []
        for gateway_id, entry in list(self._gateways.items()):
            if entry.get("status") == "online" or gateway_id in self._gateway_session_senders:
                continue
            last_seen = self._parse_iso_datetime(str(entry.get("last_seen") or ""))
            unauthenticated_app = entry.get("client_type") in APP_RELAY_CLIENT_TYPES and not entry.get("authenticated")
            if last_seen is not None and last_seen > (unauth_cutoff if unauthenticated_app else cutoff):
                continue
            if any(mapped == gateway_id for mapped in self._gateway_device_ids.values()):
                continue
            self._gateways.pop(gateway_id, None)
            for claim_id in [cid for cid, claim in self._gateway_claims.items() if claim.get("gateway_id") == gateway_id]:
                self._gateway_claims.pop(claim_id, None)
            removed.append(gateway_id)
        return removed

    def delete_gateway(self, gateway_id: str) -> bool:
        gateway_id = str(gateway_id or "").strip()
        if not gateway_id:
            return False
        device_updates: list[dict[str, Any]] = []
        with self._lock:
            if gateway_id not in self._gateways:
                return False
            now = datetime.now(timezone.utc).isoformat()
            self._gateways.pop(gateway_id, None)
            self._gateway_session_senders.pop(gateway_id, None)
            claim_ids = [claim_id for claim_id, claim in self._gateway_claims.items() if claim.get("gateway_id") == gateway_id]
            for claim_id in claim_ids:
                self._gateway_claims.pop(claim_id, None)
            device_uids = [device_uid for device_uid, mapped_gateway_id in self._gateway_device_ids.items() if mapped_gateway_id == gateway_id]
            for device_uid in device_uids:
                self._gateway_senders.pop(device_uid, None)
                self._gateway_device_ids.pop(device_uid, None)
                event_item = self._record_gateway_device_presence_locked(
                    device_uid,
                    "",
                    {"device_uid": device_uid, "connected": False, "findme_state": "disconnected"},
                    False,
                    now,
                )
                if event_item is not None:
                    device_updates.append(event_item)
            snapshot = [dict(self._gateways[key]) for key in sorted(self._gateways.keys())]
        for device in device_updates:
            self._emit_event({"type": "device_update", "item": device})
        self._emit_event({"type": "gateway_snapshot", "items": snapshot})
        return True

    def handle_gateway_claim_request(self, gateway_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        gateway_id = str(gateway_id or "").strip()
        payload = dict(payload or {})
        device_uid = self._resolve_known_device_uid(payload.get("device_uid") or "")
        claim_id = str(payload.get("claim_id") or "").strip()
        ttl_ms = int(payload.get("ttl_ms") or 30000)
        if not gateway_id:
            raise ValueError("gateway_id_required")
        if not device_uid:
            raise ValueError("device_uid_required")
        if not claim_id:
            raise ValueError("claim_id_required")
        now = datetime.now(timezone.utc).isoformat()
        claim = {
            "gateway_id": gateway_id,
            "device_uid": device_uid,
            "claim_id": claim_id,
            "ttl_ms": ttl_ms,
            "state": "requested",
            "requested_at": now,
            "updated_at": now,
            "last_error": "",
        }
        with self._lock:
            self._gateway_claims[claim_id] = claim
            target_sender = self._gateway_session_senders.get(gateway_id)
            device_sender = self._gateway_senders.get(device_uid)
        if device_sender is None:
            claim["state"] = "waiting_for_device"
            claim["last_error"] = "device_not_connected"
            self._update_gateway_claim(claim, target_sender)
            return dict(claim)
        command_payload = {
            "command": "findme_switch_gateway",
            "request_id": "findme-claim-{}".format(claim_id),
            "preferred_gateway_id": gateway_id,
            "claim_id": claim_id,
            "ttl_ms": ttl_ms,
        }
        try:
            self.publish_command(device_uid, command_payload)
            claim["state"] = "switch_command_queued"
        except RuntimeError as exc:
            claim["state"] = "failed"
            claim["last_error"] = str(exc)
        self._update_gateway_claim(claim, target_sender)
        return dict(claim)

    def _update_gateway_claim(self, claim: dict[str, Any], sender: Callable[[dict[str, Any]], None] | None = None) -> None:
        claim = dict(claim)
        claim["updated_at"] = datetime.now(timezone.utc).isoformat()
        with self._lock:
            self._gateway_claims[str(claim.get("claim_id") or "")] = claim
        event = {"type": "gateway_claim_update", **claim}
        if sender is not None:
            try:
                sender(event)
            except Exception:
                pass
        self._emit_event(event)

    def record_gateway_status(self, device_uid: str, payload: dict[str, Any]) -> None:
        self._record_status(device_uid, payload)

    def record_gateway_result(self, device_uid: str, payload: dict[str, Any]) -> None:
        self._record_result(device_uid, payload)

    def record_gateway_result_chunk(self, device_uid: str, payload: dict[str, Any]) -> None:
        """One page of a reply a Hub relays in pieces.

        The Hub forwards each page of the device's paged reply as it arrives
        (`page` is the device's own result_chunk envelope). Once every page
        is in, the joined reply is recorded like any single-frame result.
        """
        page = payload.get("page") if isinstance(payload.get("page"), dict) else {}
        assembled = self._result_chunks.add({
            "device_uid": device_uid,
            "request_id": payload.get("request_id"),
            "chunk": page.get("chunk"),
            "chunks": page.get("chunks"),
            "data": page.get("data"),
        })
        if assembled is None:
            return
        result = normalize_device_result(assembled["payload"], fallback_command=str(payload.get("command") or ""))
        result["device_uid"] = device_uid
        result["request_id"] = assembled["request_id"]
        for key in ("gateway_id", "transport_path"):
            if payload.get(key):
                result[key] = payload[key]
        self._record_result(device_uid, result)

    def record_gateway_packet(self, payload: bytes) -> None:
        self._handle_udp_datagram(payload, ("gateway", 0))
