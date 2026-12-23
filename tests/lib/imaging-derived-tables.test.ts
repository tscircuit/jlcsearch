import { expect, test } from "bun:test"
import {
  cameraTableSpec,
  imageSensorTableSpec,
} from "lib/db/derivedtables/imaging"

const part = (overrides: Record<string, unknown>) =>
  ({
    source_subcategory: "Image Sensors",
    lcsc: 890206,
    mfr: "AR0144CSSC20SUKA0-CPBR",
    package: "ODCSP-69(5.6x5.6)",
    description: "",
    extra: null,
    stock: 85,
    price: "1-9:20.72,10-:19.00",
    basic: 0,
    preferred: 1,
    ...overrides,
  }) as any

test("extracts image sensor specs without mistaking pixel or package dimensions for resolution", () => {
  const attributes = {
    "Sensor Type": "CMOS Image Sensor",
    "Active Pixel Array": "1280Hx800V",
    Features: "Regional image control、Global shutter",
  }
  const rows = imageSensorTableSpec.mapToTable([
    part({ extra: JSON.stringify({ attributes }) }),
    part({
      mfr: "UNSPECIFIED-CCD",
      description:
        "5.25umx64um CCD Image Sensor QFN-16(6x19) Image Sensors ROHS",
      extra: '{"attributes":{"Active Pixel Array":"-"}}',
    }),
    part({
      source_subcategory: "Camera Sensors",
      description: "1920Hx1080V CMOS camera sensor rolling shutter",
      extra: "{invalid",
      stock: 0,
    }),
    part({ description: "- Image Sensors ROHS" }),
  ])
  expect(rows[0]).toMatchObject({
    lcsc: 890206,
    sensor_type: "CMOS",
    array_type: "Area",
    resolution: "1280x800",
    shutter: "Global",
    stock: 85,
    in_stock: true,
    price1: 20.72,
    is_basic: false,
    is_preferred: true,
    attributes,
  })
  expect(rows[1]).toMatchObject({
    sensor_type: "CCD",
    array_type: null,
    resolution: null,
    shutter: null,
  })
  expect(rows[2]).toMatchObject({
    sensor_type: "CMOS",
    resolution: "1920x1080",
    shutter: "Rolling",
    in_stock: false,
  })
  expect(rows[3]).toMatchObject({
    sensor_type: null,
    resolution: null,
    shutter: null,
  })
})

test("uses documented active pixels for sparse catalog entries and preserves supplied specs", () => {
  const rows = imageSensorTableSpec.mapToTable([
    part({ mfr: "TCD1254GFG(8Z,AA2)" }),
    part({ mfr: "IMX678-AAQR1-G", extra: '{"attributes":"broken"}' }),
    part({ mfr: "AR0143ATSC00XUEA1-DPBR", description: "1344Hx968V" }),
    part({
      mfr: "IMX675-AAQR-G",
      extra: '{"attributes":{"Active Pixel Array":"2592×1944"}}',
    }),
  ])
  expect(rows[0]).toMatchObject({ sensor_type: "CCD", resolution: "2500x1" })
  expect(rows[1]).toMatchObject({
    sensor_type: "CMOS",
    resolution: "3856x2176",
  })
  expect(rows[2]).toMatchObject({ resolution: "1344x968", shutter: "Rolling" })
  expect(rows[3]).toMatchObject({ resolution: "2592x1944" })
})

test("distinguishes camera modules and area sensors from single and three-row scanners", () => {
  const parts = [
    part({ mfr: "S13131-1536(DYWH)" }),
    part({ mfr: "UPD8874CY-A", description: "10800Hx3V CCD Image Sensor" }),
    part({ mfr: "CAM-5G0-079CLR", package: "-" }),
    part({ mfr: "LCKFB-GC2093-200W-MIPI-AF-V1", package: "" }),
    part({ mfr: "IMX377CQT", package: "LGA-98" }),
  ]
  expect(imageSensorTableSpec.mapToTable(parts)).toMatchObject([
    { array_type: "Linear", resolution: "1536x1" },
    { array_type: "Linear", resolution: "10800x3" },
    null,
    null,
    {
      array_type: "Area",
      sensor_type: "CMOS",
      package: "LGA-98",
      resolution: "4024x3036",
    },
  ])
  expect(cameraTableSpec.mapToTable(parts)).toMatchObject([
    null,
    null,
    {
      array_type: "Area",
      sensor_type: "CMOS",
      package: "Module",
      resolution: "644x604",
    },
    {
      array_type: "Area",
      sensor_type: "CMOS",
      package: "Module",
      resolution: "1920x1080",
    },
    null,
  ])
})

test("separates assembled cameras from sensors even when both use chip packages", () => {
  const parts = [
    part({ mfr: "OVM6211-RADA", package: "BGA" }),
    part({ mfr: "OVM7692-RAAA", package: "CSP-25" }),
    part({ mfr: "OV2640 Camera Board", source_subcategory: "Sensor Modules" }),
    part({ mfr: "OV2640", package: "CSP" }),
    part({ mfr: "IMX335LQN-C", source_subcategory: "Sensor Modules" }),
    part({ mfr: "X1", description: "Autofocus Camera Module" }),
    part({ mfr: "X2", package: "Module" }),
    part({ mfr: "X3", source_subcategory: "Camera Boards" }),
  ]
  const cameras = cameraTableSpec.mapToTable(parts)
  expect(cameras[0]).toMatchObject({ package: "BGA" })
  expect(cameras.map((row) => row?.mfr ?? null)).toEqual([
    "OVM6211-RADA",
    "OVM7692-RAAA",
    "OV2640 Camera Board",
    null,
    null,
    "X1",
    "X2",
    "X3",
  ])
  expect(
    imageSensorTableSpec.mapToTable(parts).map((row) => row?.mfr ?? null),
  ).toEqual([null, null, null, "OV2640", "IMX335LQN-C", null, null, null])
})

test("excludes navigation ICs, unrelated optical parts, accessories and misclassified chips", () => {
  for (const candidate of [
    { mfr: "PMW3360DM-T2QU" },
    { source_subcategory: "Sensor Modules", mfr: "Motion detector" },
    { source_subcategory: "Ambient Light Sensors" },
    { description: "Lens for CMOS image sensor" },
    { description: "Camera module connector" },
    { description: "Adapter for camera module" },
    { mfr: "OVP0921-RADA" },
    { mfr: "XS5013" },
    { mfr: "TR-EVO-MINI-I2C" },
    { mfr: "74VHC32FT(BJ)", description: "TSSOP14B Logic Gates ROHS" },
    { mfr: "74VHC163FT(BJ)", description: "Counters, Dividers ROHS" },
    { mfr: "OV00491-B69G-1C", description: "BGA-169(7x7) Image Sensors ROHS" },
    { mfr: "ADSD3500BCBZRL7", description: "Image Sensors ROHS" },
  ]) {
    expect(imageSensorTableSpec.mapToTable([part(candidate)])).toEqual([null])
    expect(cameraTableSpec.mapToTable([part(candidate)])).toEqual([null])
  }
})
