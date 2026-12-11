import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Folder, X } from "lucide-react";

import { useI18n } from "../i18n";
import { BatteryStatusIndicator } from "../components/BatteryStatusIndicator";
import { boardProfileForHardwareModel, displayHardwareModel } from "../lib/boardProfile";
import { batteryIndicatorState } from "../lib/batteryProfile";
import { isHubRelayed, isUsbWired, relayDisplayName, useDevicesPolling, type NormalizedDevice } from "../lib/device";
import { deviceClassName, statusDot } from "../lib/deviceStatus";
import { magnetometerHint } from "../lib/magCalibration";
import { magHintLabel } from "../components/magCalibration/MagnetometerPanel";

const FOLDER_PREVIEW_MAX_ITEMS = 6;

type LaunchpadFolder = {
  id: string;
  label: string;
  devices: NormalizedDevice[];
  tone: "online" | "offline" | "custom";
};

function deviceStateLabel(device: NormalizedDevice, t: (key: string) => string) {
  if (device.connectionState === "reconnecting") return t("reconnecting");
  if (device.connectionState === "offline") return t("offline");
  return device.mode;
}

function batteryLabel(device: NormalizedDevice, t: (key: string) => string) {
  if (device.batteryState === "charging") return t("batteryChargingOrMissing");
  if (device.batteryState === "charge_done") return t("batteryChargeDone");
  if (device.batteryState === "not_charging") return t("batteryNotCharging");
  return "-";
}

function batteryPercentLabel(percent: number | null) {
  if (percent === null) return "-";
  return `${percent.toFixed(percent % 1 === 0 ? 0 : 1)}%`;
}

function deviceMacSuffix(uid: string) {
  return uid.slice(-4).toUpperCase();
}

function renderDeviceCode(uid: string) {
  const suffix = deviceMacSuffix(uid);
  return (
    <span className="device-code-mark">
      <span>{suffix.slice(0, 2)}</span>
      <span>{suffix.slice(2, 4)}</span>
    </span>
  );
}

// The magnetometer's calibration reminder (only while it is switched on).
function renderMagBadge(device: NormalizedDevice, t: (key: string) => string) {
  const status = device.raw.last_status && typeof device.raw.last_status === "object" ? (device.raw.last_status as Record<string, unknown>) : {};
  const hint = magnetometerHint(status.magnetometer, Date.now());
  const label = magHintLabel(t, hint);
  if (!label || !hint) return null;
  return <span className={`device-badge mag-hint ${hint.state}`} title={label}>{label}</span>;
}

function renderDeviceCard(device: NormalizedDevice, t: (key: string) => string) {
  const batteryIndicator = batteryIndicatorState(
    boardProfileForHardwareModel(device.hardwareModel).supportsBatteryPercentageIndicator,
    device.batterySocPercent,
    device.batteryState === "charging",
  );
  return (
    <article key={device.uid} className={`device-card ${deviceClassName(device)}`}>
      <Link className="device-main-link" to={`/device/${encodeURIComponent(device.uid)}/settings`}>
        <div className="device-icon" aria-hidden="true">{renderDeviceCode(device.uid)}</div>
        <div className="device-card-copy">
          <div className="device-card-header">
            <h3>{device.displayName}</h3>
            <span className={`device-badge ${deviceClassName(device)}`}>
              {deviceStateLabel(device, t)}
            </span>
            {isHubRelayed(device.raw) ? <span className="device-badge hub-relay">{t("deviceViaHub")}</span> : null}
            {isUsbWired(device.raw) ? <span className="device-badge usb-wired" title={t("deviceViaUsbLong").replace("{relay}", relayDisplayName(device.raw))}>{t("deviceViaUsb")}</span> : null}
            {device.devMode ? (
              <span className="device-badge dev-mode" title={t("devModeWarning")}>
                {t("devModeBadge")}
              </span>
            ) : null}
            {renderMagBadge(device, t)}
          </div>
          <div className="device-uid">{device.uid}</div>
          <div className="device-meta-grid">
            <span>{t("hardwareModel")}: {displayHardwareModel(device.hardwareModel)}</span>
            <span>Firmware: {device.firmwareVersion}</span>
            <span>Protocol: {device.protocol}</span>
            <span className="device-battery-reading">
              {batteryIndicator ? (
                <>
                  <BatteryStatusIndicator
                    fillPercent={batteryIndicator.fillPercent}
                    charging={batteryIndicator.charging}
                    ariaLabel={`${t("battery")}: ${batteryIndicator.label ?? t("batteryUnknown")}${batteryIndicator.charging ? `, ${t("batteryChargingOrMissing")}` : ""}`}
                  />
                  <span aria-hidden="true">{t("battery")}: <strong>{batteryPercentLabel(device.batterySocPercent)}</strong> <small>{batteryLabel(device, t)}</small></span>
                </>
              ) : <>{t("battery")}: <strong>{batteryPercentLabel(device.batterySocPercent)}</strong> <small>{batteryLabel(device, t)}</small></>}
            </span>
            <span>{t("transport")}: {device.transportMode}</span>
            <span>{t("log")}: {device.logging}</span>
            <span>{t("lastSeen")}: {device.lastSeen}</span>
          </div>
        </div>
      </Link>
      <div className="device-card-actions">
        <Link className="button" to={`/visualization?device=${encodeURIComponent(device.uid)}`}>
          {t("navVisualize")}
        </Link>
        <Link className="button" to={`/device/${encodeURIComponent(device.uid)}/settings`}>
          {t("settingsApp")}
        </Link>
        <Link className="button" to={`/device/${encodeURIComponent(device.uid)}/files`}>
          {t("deviceFiles")}
        </Link>
        <Link className="button" to={`/device/${encodeURIComponent(device.uid)}/commands`}>
          {t("advancedCommands")}
        </Link>
        <Link className="button" to={`/device/${encodeURIComponent(device.uid)}/wiki`}>
          {t("deviceWiki")}
        </Link>
      </div>
    </article>
  );
}

export function LaunchpadPage() {
  const { t } = useI18n();
  const { normalized, errorMessage } = useDevicesPolling();
  const [activeFolder, setActiveFolder] = useState<LaunchpadFolder | null>(null);

  const folders = useMemo<LaunchpadFolder[]>(() => {
    const online: NormalizedDevice[] = [];
    const offline: NormalizedDevice[] = [];
    const customGroups = new Map<string, NormalizedDevice[]>();

    normalized.forEach((device) => {
      if (device.connectionState === "online") {
        online.push(device);
      } else {
        offline.push(device);
      }
      // device.device_group remains the backend payload source-of-truth for custom folders.
      const customGroup = String(device.raw.device_group ?? device.deviceGroup ?? "");
      if (customGroup) {
        const current = customGroups.get(customGroup) ?? [];
        current.push(device);
        customGroups.set(customGroup, current);
      }
    });

    const sortDevices = (items: NormalizedDevice[]) =>
      items.slice().sort((left, right) => left.displayName.localeCompare(right.displayName));

    return [
      {
        id: "default-online",
        label: t("deviceGroupOnline"),
        devices: sortDevices(online),
        tone: "online",
      },
      {
        id: "default-offline",
        label: t("deviceGroupOffline"),
        devices: sortDevices(offline),
        tone: "offline",
      },
      ...Array.from(customGroups.entries())
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([label, devices]) => ({
          id: `custom:${label}`,
          label,
          devices: sortDevices(devices),
          tone: "custom" as const,
        })),
    ];
  }, [normalized, t]);

  const activeFolderSnapshot = activeFolder ? folders.find((folder) => folder.id === activeFolder.id) ?? activeFolder : null;

  useEffect(() => {
    if (!activeFolder) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setActiveFolder(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeFolder]);

  return (
    <>
      <section className="page-header desktop-header">
        <div>
          <h2>{t("desktopTitle")}</h2>
        </div>
      </section>
      {errorMessage ? <p className="notice error">{errorMessage}</p> : null}

      <section className="desktop-section launchpad-groups">
        {normalized.length === 0 ? (
          <div className="panel empty-device-state">
            <div className="empty-device-visual" aria-hidden="true">
              <div className="empty-device-rings">
                <span />
                <span />
                <span />
              </div>
              <div className="empty-device-icon">NH</div>
            </div>
            <div className="empty-device-copy">
              <h4>{t("emptyDevicesTitle")}</h4>
              <p>{t("emptyDevicesCopy")}</p>
              <div className="empty-device-checks" aria-label={t("emptyDevicesChecklist")}>
                <span>{t("emptyDevicesServer")}</span>
                <span>{t("emptyDevicesWifi")}</span>
                <span>{t("emptyDevicesControl")}</span>
              </div>
            </div>
          </div>
        ) : null}
        <div className="folder-grid">
          {folders.map((folder) => (
            <button
              key={folder.id}
              className={`folder-preview-card ${folder.tone}`}
              type="button"
              disabled={folder.devices.length === 0}
              onClick={() => setActiveFolder(folder)}
            >
              <div className="folder-preview-header">
                <div className="folder-preview-title">
                  <Folder size={18} strokeWidth={1.8} />
                  <strong>{folder.label}</strong>
                </div>
                <span className="folder-count-badge">{folder.devices.length}</span>
              </div>
              {folder.devices.length > 0 ? (
                <>
                  <div className="folder-preview-devices">
                    {folder.devices.slice(0, FOLDER_PREVIEW_MAX_ITEMS).map((device) => (
                      <div key={device.uid} className={`folder-device-item ${deviceClassName(device)}`}>
                        <span className={statusDot(device)} />
                        <span className="folder-device-name">{device.displayName}</span>
                        <span className="folder-device-mode">{device.mode}</span>
                      </div>
                    ))}
                    {folder.devices.length > FOLDER_PREVIEW_MAX_ITEMS ? (
                      <div className="folder-device-overflow">
                        <span>+{folder.devices.length - FOLDER_PREVIEW_MAX_ITEMS} more</span>
                      </div>
                    ) : null}
                  </div>
                </>
              ) : (
                <div className="folder-preview-empty" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                  <span />
                </div>
              )}
            </button>
          ))}
        </div>
      </section>

      {activeFolderSnapshot ? (
        // The same dimmed, blurred scrim and scale-in panel as every other
        // dialog; clicking outside or Escape closes it.
        <div className="modal-backdrop" role="presentation" onClick={() => setActiveFolder(null)}>
          <div
            className="modal-panel folder-overlay-panel"
            role="dialog"
            aria-modal="true"
            aria-label={activeFolderSnapshot.label}
            onClick={(event) => event.stopPropagation()}
          >
            <div className="folder-overlay-header">
              <div>
                <h3>{activeFolderSnapshot.label}</h3>
                <p>{activeFolderSnapshot.devices.length} {t("discoveredDevices").toLowerCase()}</p>
              </div>
              <button className="button icon-button" type="button" aria-label={t("closeToast")} onClick={() => setActiveFolder(null)}>
                <X size={18} />
              </button>
            </div>
            <div className="device-grid folder-overlay-grid">
              {activeFolderSnapshot.devices.map((device) => renderDeviceCard(device, t))}
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
