// NH IDE (formerly App Studio) lives at /ide. Older builds shipped the page
// at /sdk (v0.10.0) and /studio; both still land on it. The relay app
// "NH Studio" is unrelated and has no route here.
export const IDE_PATH = "/ide";

export const LEGACY_IDE_PATHS: readonly string[] = ["/studio", "/sdk"];

/** Where an old IDE path lands, keeping the query (e.g. ?device=). */
export function ideRedirectTarget(search = ""): string {
  return `${IDE_PATH}${search}`;
}
