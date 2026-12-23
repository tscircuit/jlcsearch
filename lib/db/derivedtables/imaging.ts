import type { BaseComponent } from "./component-base"
import {
  CAMERA_CANDIDATE_SUBCATEGORIES,
  IMAGE_SENSOR_SUBCATEGORIES,
  opticalSensorTableSpec,
} from "./optical-sensor"
import type { DerivedTableSpec } from "./types"

interface ImagingPart extends BaseComponent {
  package: string
  sensor_type: string | null
  array_type: string | null
  resolution: string | null
  shutter: string | null
}

// The archive files some logic ICs (e.g. 74VHC32FT) and RF front ends under
// Image Sensors. Keep sparsely described imagers unless there is contrary evidence.
const OTHER_COMPONENT =
  /\b(?:logic gates?|counters?,? dividers?|signal switches|rf front end circuits|camera (?:module |board )?(?:lens(?:es)?|connectors?|cables?|adapters?|drivers?)|(?:adapter|connector|cable|driver) for (?:a )?camera)\b/i

// Companion ICs listed as "Image Sensors" even in the live catalog.
const CAMERA_COMPANION =
  /^(?:OV00(?:491|580|680)-|OVP0921-|XS5013$|TR-EVO-MINI-|OAH0428-|ADSD3500|AD9821|AP0101CS|OPT9221|STMIPID02)/i

// Fill gaps only for documented models. See docs/cameras-and-image-sensors.md for sources.
const CAMERA_SPECS: Array<
  [model: RegExp, type: string, resolution: string, shutter?: string]
> = [
  [/^S13131-1536\b/i, "CMOS", "1536x1"],
  [/^S10227-10\b/i, "CMOS", "512x1"],
  [/^TCD1103GFG\b/i, "CCD", "1500x1"],
  [/^TCD1209DG\b/i, "CCD", "2048x1"],
  [/^TCD1254GFG\b/i, "CCD", "2500x1"],
  [/^TCD1304DG\b/i, "CCD", "3648x1"],
  [/^AR0136AT/i, "CMOS", "1280x960"],
  [/^AR0143AT/i, "CMOS", "1344x968", "Rolling"],
  [/^AR0233AT/i, "CMOS", "2048x1280", "Rolling"],
  [/^IMX335LQN\b/i, "CMOS", "2616x1960"],
  [/^IMX377CQT\b/i, "CMOS", "4024x3036"],
  [/^IMX385LQR\b/i, "CMOS", "1937x1097"],
  [/^IMX415-AAQR\b/i, "CMOS", "3864x2176"],
  [/^IMX515-AAQN\b/i, "CMOS", "3864x2176"],
  [/^IMX675-AAQR\b/i, "CMOS", "2608x1960"],
  [/^IMX678-AAQR1?\b/i, "CMOS", "3856x2176"],
  [/^MLX90640ESF-/i, "Thermal", "32x24"],
  [/^LCKFB-GC2093-/i, "CMOS", "1920x1080", "Rolling"],
  [/^CAM-5G0-(?:079|158)CLR\b/i, "CMOS", "644x604", "Global"],
  [/^OV2640 Camera Board$/i, "CMOS", "1632x1220"],
]

function getArrayType(resolution: string | null, mfr: string) {
  // These color line scanners have three rows, one per color.
  if (/^UPD88(?:72|74|80)CY\b/i.test(mfr)) return "Linear"
  if (!resolution) return null
  const [width, height] = resolution.split("x").map(Number)
  if (width === 1 || height === 1) return "Linear"
  return width > 3 && height > 3 ? "Area" : null
}

// Archive and live rows share the optical classifier, which already separates
// navigation sensors from imagers. Preserve each importer's stock/price types.
export function classifyImagingPart<
  T extends {
    mfr: string
    package: string
    sensor_type: string
    description: string
    attributes: Record<string, string> | string
  },
>(sensor: T) {
  const isCamera = sensor.sensor_type === "Camera Modules"
  if (
    (!isCamera && !IMAGE_SENSOR_SUBCATEGORIES.includes(sensor.sensor_type)) ||
    CAMERA_COMPANION.test(sensor.mfr) ||
    OTHER_COMPONENT.test(sensor.description)
  )
    return null

  const { sensor_type, ...part } = sensor
  const [, fallbackType, fallbackResolution, fallbackShutter] =
    CAMERA_SPECS.find(([pattern]) => pattern.test(sensor.mfr)) ?? []
  let attrs: Record<string, string> = {}
  try {
    attrs =
      typeof sensor.attributes === "string"
        ? (JSON.parse(sensor.attributes) ?? {})
        : sensor.attributes
  } catch {
    // A malformed attribute blob should not hide a catalogued imager.
  }
  const type =
    String(attrs["Sensor Type"] ?? "").match(/CMOS|CCD/i) ??
    sensor.description.match(/\b(?:CMOS|CCD)(?= (?:image|camera) sensor)/i)
  // JLCPCB writes active pixels as 1920Hx1080V. Bare dimensions in the
  // description can be package or pixel sizes, so require H and V there.
  const pixels =
    String(attrs["Active Pixel Array"] ?? "")
      .trim()
      .match(/^(\d+)\s*H?\s*[x×]\s*(\d+)\s*V?$/i) ??
    sensor.description.match(/\b(\d+)H[x×](\d+)V\b/i)
  const resolution = pixels
    ? `${pixels[1]}x${pixels[2]}`
    : (fallbackResolution ?? null)
  const features = `${attrs.Features ?? ""} ${sensor.description}`
  const row = {
    ...part,
    package:
      !sensor.package || sensor.package === "-"
        ? isCamera
          ? "Module"
          : ""
        : sensor.package,
    sensor_type: type?.[0].toUpperCase() ?? fallbackType ?? null,
    array_type: getArrayType(resolution, sensor.mfr),
    resolution,
    shutter: /\bglobal shutter\b/i.test(features)
      ? "Global"
      : /\brolling shutter\b/i.test(features)
        ? "Rolling"
        : (fallbackShutter ?? null),
  }
  return { table: isCamera ? "camera" : "image_sensor", row } as const
}

const createImagingTableSpec = (
  tableName: "camera" | "image_sensor",
): DerivedTableSpec<ImagingPart> => ({
  tableName,
  extraColumns: [
    { name: "package", type: "text" },
    { name: "sensor_type", type: "text" },
    { name: "array_type", type: "text" },
    { name: "resolution", type: "text" },
    { name: "shutter", type: "text" },
    { name: "is_basic", type: "boolean" },
    { name: "is_preferred", type: "boolean" },
  ],
  indexes: [
    { name: `idx_${tableName}_stock`, columns: ["stock"] },
    { name: `idx_${tableName}_package_stock`, columns: ["package", "stock"] },
    { name: `idx_${tableName}_type_stock`, columns: ["sensor_type", "stock"] },
    {
      name: `idx_${tableName}_resolution_stock`,
      columns: ["resolution", "stock"],
    },
  ],
  listCandidateComponents: (db) =>
    db
      .selectFrom("components")
      .innerJoin("categories", "components.category_id", "categories.id")
      .selectAll("components")
      .select("categories.subcategory as source_subcategory")
      .where("categories.subcategory", "in", CAMERA_CANDIDATE_SUBCATEGORIES),
  mapToTable: (components) =>
    opticalSensorTableSpec.mapToTable(components).map((sensor) => {
      const match = sensor && classifyImagingPart(sensor)
      return match?.table === tableName ? match.row : null
    }),
})

export const cameraTableSpec = createImagingTableSpec("camera")
export const imageSensorTableSpec = createImagingTableSpec("image_sensor")
